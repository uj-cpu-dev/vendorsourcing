import { withOwner } from '../lib/db.js';
import { parseFeed } from './feed.js';

/**
 * Fetch the news feeds and store what is new.
 *
 * Runs on the worker, on a schedule — NOT on page load. Two reasons: the
 * screen stays instant because it reads our own table, and NAR gets one
 * request an hour from us rather than one per visitor per page view.
 *
 * Nothing here can spend money. Worth stating because everything else the
 * worker does is bounded by the Google budget, and this deliberately is not.
 */

export type FetchLike = (url: string, init?: {
  headers?: Record<string, string>;
  signal?: AbortSignal;
}) => Promise<{
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface NewsOptions {
  fetchFn?: FetchLike;
  timeoutMs?: number;
  log?: (msg: string) => void;
}

export interface NewsResult {
  feedsChecked: number;
  notModified: number;
  newArticles: number;
  updated: number;
  failures: number;
}

interface FeedRow {
  id: string;
  org_id: string | null;
  source: string;
  url: string;
  etag: string | null;
  last_modified: string | null;
}

// Identify ourselves. A publisher who wants to rate-limit or block us should
// be able to, and an anonymous scraper is the thing they block first.
const USER_AGENT =
  'MiniMaxPropertiesNewsReader/1.0 (+https://app.minimaxproperties.com)';

export async function runNews(opts: NewsOptions = {}): Promise<NewsResult> {
  const log = opts.log ?? (() => {});
  const doFetch = (opts.fetchFn ?? globalThis.fetch) as FetchLike;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  const result: NewsResult = {
    feedsChecked: 0, notModified: 0, newArticles: 0, updated: 0, failures: 0,
  };

  return withOwner(async (c) => {
    const due = await c.query<FeedRow>('select * from news_feeds_due()');
    if (due.rowCount === 0) return result;

    // Every org sees the global feeds, so a global feed is stored once per
    // org. Fetched ONCE, though — the network call is the expensive part.
    const orgs = await c.query<{ id: string }>('select id from organisations');

    for (const feed of due.rows) {
      result.feedsChecked++;

      const headers: Record<string, string> = {
        'user-agent': USER_AGENT,
        accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8',
      };
      // Conditional request: a publisher with nothing new answers 304 with no
      // body at all.
      if (feed.etag) headers['if-none-match'] = feed.etag;
      if (feed.last_modified) headers['if-modified-since'] = feed.last_modified;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await doFetch(feed.url, { headers, signal: controller.signal });

        if (res.status === 304) {
          result.notModified++;
          await c.query('select record_feed_fetch($1,$2,null,null,null)',
            [feed.id, 304]);
          log(`${feed.source}: not modified`);
          continue;
        }

        if (!res.ok) {
          result.failures++;
          await c.query('select record_feed_fetch($1,$2,null,null,$3)',
            [feed.id, res.status, `HTTP ${res.status}`]);
          log(`${feed.source}: HTTP ${res.status}`);
          continue;
        }

        const xml = await res.text();
        const items = parseFeed(xml, feed.url);

        if (items.length === 0) {
          // Parsed but empty is suspicious — a redirect to an HTML page, or a
          // format change. Record it as a failure so backoff applies and the
          // health view shows it, rather than quietly returning nothing.
          result.failures++;
          await c.query('select record_feed_fetch($1,$2,$3,$4,$5)',
            [feed.id, res.status, res.headers.get('etag'),
             res.headers.get('last-modified'),
             'parsed 0 items — feed format may have changed']);
          log(`${feed.source}: parsed 0 items`);
          continue;
        }

        // Store for the feed's own org, or for every org if it is global.
        const targets = feed.org_id ? [feed.org_id] : orgs.rows.map((o) => o.id);

        for (const orgId of targets) {
          for (const item of items) {
            const r = await c.query<{ upsert_article: boolean }>(
              'select upsert_article($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as upsert_article',
              [orgId, feed.id, item.guidHash, item.title, item.summary,
               item.url, item.imageUrl, feed.source, item.author,
               item.publishedAt.toISOString(), item.topics]);
            if (r.rows[0]?.upsert_article) result.newArticles++;
            else result.updated++;
          }
        }

        await c.query('select record_feed_fetch($1,$2,$3,$4,null)',
          [feed.id, res.status, res.headers.get('etag'),
           res.headers.get('last-modified')]);
        log(`${feed.source}: ${items.length} items`);

      } catch (err) {
        result.failures++;
        const msg = (err as Error).name === 'AbortError'
          ? `timed out after ${timeoutMs}ms`
          : (err as Error).message;
        await c.query('select record_feed_fetch($1,0,null,null,$2)', [feed.id, msg]);
        log(`${feed.source}: ${msg}`);
      } finally {
        clearTimeout(timer);
      }
    }

    return result;
  });
}

/** Housekeeping. Articles have a shelf life; the table should not grow forever. */
export async function pruneNews(days = 90): Promise<number> {
  return withOwner(async (c) => {
    const r = await c.query<{ prune_articles: number }>(
      'select prune_articles($1) as prune_articles', [days]);
    return r.rows[0]?.prune_articles ?? 0;
  });
}
