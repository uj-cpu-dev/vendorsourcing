import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import type { Article, ArticleMatch } from '../types';
import { timeAgo, fullDate } from '../lib/time';
import { Empty, ErrorBox, Pill, Spinner, fmt } from '../components/ui';

/**
 * Market News — magazine layout over real estate feeds.
 *
 * Task 2.1 is the shell. It already calls the real endpoint; until Task 2.2
 * builds `/api/news` that 404s, and rather than showing a blank page we render
 * SAMPLE articles behind an unmissable banner. Fake content that cannot be
 * told apart from real content is how someone ends up quoting a made-up
 * statistic to a client, so the banner is not decoration — it is the feature.
 */

const SOURCE_TONE: Record<string, 'brand' | 'good' | 'accent' | 'neutral'> = {
  'NAR': 'brand',
  'Redfin': 'accent',
  'Zillow Research': 'good',
};

/**
 * Placeholder content, deliberately dated and obviously generic.
 *
 * Titles describe the SHAPE of the feed rather than inventing plausible
 * headlines — "Existing-home sales report" is clearly a placeholder, whereas
 * "Existing-home sales fall 4.2% in July" is a fabricated statistic someone
 * might repeat.
 */
const SAMPLE: Article[] = [
  {
    id: 's1',
    title: 'Monthly existing-home sales report',
    summary: 'The headline release, with regional breakdowns and median price '
      + 'movement. Where the hero article will sit once feeds are connected.',
    url: '#', image_url: null, source: 'NAR', source_url: null,
    author: null, published_at: new Date(Date.now() - 3 * 3600_000).toISOString(),
    fetched_at: new Date().toISOString(),
    topics: ['sales', 'prices'], saved: false, insight: null,
    matches: [], market_topics: ['home sales', 'median price'],
  },
  {
    id: 's2',
    title: 'Weekly housing market update',
    summary: 'Pending sales, new listings and price drops, updated weekly.',
    url: '#', image_url: null, source: 'Redfin', source_url: null,
    author: null, published_at: new Date(Date.now() - 26 * 3600_000).toISOString(),
    fetched_at: new Date().toISOString(),
    topics: ['inventory'], saved: false, insight: null,
    matches: [], market_topics: ['inventory'],
  },
  {
    id: 's3',
    title: 'Rental market report',
    summary: 'Asking rents by metro, year-over-year.',
    url: '#', image_url: null, source: 'Zillow Research', source_url: null,
    author: null, published_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    fetched_at: new Date().toISOString(),
    topics: ['rentals'], saved: false, insight: null,
    matches: [], market_topics: ['rent'],
  },
  {
    id: 's4',
    title: 'Construction and remodelling spend',
    summary: 'Relevant to contractor availability and what they charge.',
    url: '#', image_url: null, source: 'NAR', source_url: null,
    author: null, published_at: new Date(Date.now() - 4 * 86_400_000).toISOString(),
    fetched_at: new Date().toISOString(),
    topics: ['construction'], saved: false, insight: null,
    matches: [], market_topics: ['construction'],
  },
];

export default function News() {
  const [articles, setArticles] = useState<Article[] | null>(null);
  const [live, setLive] = useState(false);
  const [savedOnly, setSavedOnly] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    const path = savedOnly ? '/api/news/saved' : '/api/news?limit=20';
    void api<Article[]>(path).then(
      (rows) => { setArticles(rows); setLive(true); },
      (err) => {
        // 404 means Task 2.2 has not shipped yet — expected, not an error.
        if (err instanceof ApiError && err.status === 404) {
          setArticles(SAMPLE); setLive(false);
        } else {
          setError(err); setArticles(SAMPLE); setLive(false);
        }
      });
  }, [savedOnly]);

  /**
   * Optimistic toggle.
   *
   * A bookmark is trivial and reversible, so waiting on the round trip to
   * fill in the star just makes the button feel broken. Reverts on failure.
   */
  async function toggleSave(article: Article) {
    if (!live) return;
    const next = !article.saved;
    setArticles((prev) => prev?.map(
      (a) => (a.id === article.id ? { ...a, saved: next } : a)) ?? prev);
    try {
      await api(`/api/news/${article.id}/save`,
        { method: next ? 'PUT' : 'DELETE', body: next ? {} : undefined });
      // In the saved-only view, un-saving should remove the card.
      if (!next && savedOnly) {
        setArticles((prev) => prev?.filter((a) => a.id !== article.id) ?? prev);
      }
    } catch (err) {
      setError(err);
      setArticles((prev) => prev?.map(
        (a) => (a.id === article.id ? { ...a, saved: !next } : a)) ?? prev);
    }
  }

  if (!articles) {
    return <div className="py-12 text-center"><Spinner label="Loading…" /></div>;
  }

  const [hero, ...rest] = articles;

  return (
    <div className="space-y-6">
      {!live && (
        <div role="status"
             className="rounded-2xl border border-warn-500/30 bg-warn-50 px-5 py-4 text-[13px]">
          <p className="font-semibold text-amber-900">
            Sample layout — no feeds connected yet
          </p>
          <p className="mt-1 text-amber-800">
            These articles are placeholders so the layout can be reviewed. Real
            headlines from NAR, Redfin and Zillow Research arrive in Task 2.2.
            Nothing here is a real figure — do not quote any of it.
          </p>
        </div>
      )}

      {error != null && <ErrorBox error={error} />}

      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="sr-only">
          <h1>Market news</h1>
          <p className="mt-1 text-sm text-ink-600">
            Housing data and industry reporting, in one place. Useful context
            before a call with an owner or an advisor.
          </p>
        </div>
        <div className="flex gap-0.5 rounded-xl bg-ink-100 p-1">
          {[{ id: false, label: 'Latest' }, { id: true, label: 'Saved' }].map((t) => (
            <button key={String(t.id)} onClick={() => setSavedOnly(t.id)}
              className={`rounded-lg px-3 py-1.5 text-[13px] font-medium
                          transition-all duration-150 ${
                savedOnly === t.id ? 'bg-brand-50 text-brand-700'
                                   : 'text-ink-600 hover:bg-ink-100'}`}>
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {!hero ? (
        <Empty>
          {savedOnly
            ? 'Nothing saved yet. Use the bookmark on any article to keep it here.'
            : 'Nothing published yet.'}
        </Empty>
      ) : (
        <>
          <HeroArticle article={hero} live={live} onSave={toggleSave} />
          {rest.length > 0 && (
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {rest.map((a) => (
                <ArticleCard key={a.id} article={a} live={live} onSave={toggleSave} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Save for later. Personal to the user, not shared with the org.
 */
function SaveButton({ saved, onClick, disabled }: {
  saved: boolean; onClick: () => void; disabled?: boolean;
}) {
  return (
    <button
      onClick={(e) => { e.preventDefault(); e.stopPropagation(); onClick(); }}
      disabled={disabled}
      aria-pressed={saved}
      aria-label={saved ? 'Remove from saved' : 'Save for later'}
      title={disabled ? 'Available once feeds are connected'
                      : saved ? 'Remove from saved' : 'Save for later'}
      className={`shrink-0 rounded-lg p-1.5 transition-colors duration-150
                  disabled:opacity-40 ${
        saved ? 'text-brand-600 hover:bg-brand-50'
              : 'text-ink-400 hover:bg-ink-100 hover:text-ink-700'}`}>
      <svg width="16" height="16" viewBox="0 0 24 24"
           fill={saved ? 'currentColor' : 'none'} stroke="currentColor"
           strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
      </svg>
    </button>
  );
}

/**
 * The Advisor Insight box.
 *
 * NOT a generated summary. Every line is a fact from our own contractor
 * table — "mentions roofing, you hold 12 roofers, 9 contactable" — which is
 * more useful than an LLM paragraph and cannot invent a statistic the article
 * does not contain. We only hold ~400 characters of each article; summarising
 * that with a model would be inviting someone to quote something untrue.
 */
function InsightBox({ article }: { article: Article }) {
  const matches = article.matches ?? [];
  const topics = article.market_topics ?? [];
  if (matches.length === 0 && topics.length === 0 && !article.insight) return null;

  return (
    <div className="rounded-2xl border border-brand-200 bg-brand-50/70 p-5">
      <p className="text-xs font-semibold uppercase tracking-wide text-brand-700">
        How this affects your market
      </p>

      {matches.length > 0 ? (
        <ul className="mt-2 space-y-1.5">
          {matches.map((m: ArticleMatch) => (
            <li key={m.trade_label} className="text-sm text-ink-800">
              Mentions <strong>{m.keyword}</strong> — you have{' '}
              <strong className="nums">{fmt(m.contractors)}</strong>{' '}
              {m.trade_label}
              {m.contractors === 1 ? '' : 's'}
              {m.contactable > 0 && (
                <>, <strong className="nums text-emerald-700">
                  {fmt(m.contactable)}</strong> with an email address</>
              )}.
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-sm text-ink-600">
          No direct match to a trade you currently source.
        </p>
      )}

      {topics.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {topics.map((t) => (
            <span key={t}
                  className="rounded bg-white px-2 py-0.5 text-xs text-brand-700">
              {t}
            </span>
          ))}
        </div>
      )}

      {article.insight && (
        <p className="mt-3 border-t border-brand-200 pt-2.5 text-sm italic text-ink-700">
          {article.insight}
        </p>
      )}

      <p className="mt-2.5 text-[11px] text-ink-400">
        Matched on keywords, counted from your own contractor table. Not a
        summary of the article — read it for what it actually says.
      </p>
    </div>
  );
}

/** Source badge + relative time. Shared so the hero and the cards agree. */
function Meta({ article }: { article: Article }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Pill tone={SOURCE_TONE[article.source] ?? 'neutral'}>{article.source}</Pill>
      <span className="text-xs text-ink-400" title={fullDate(article.published_at)}>
        {timeAgo(article.published_at)}
      </span>
      {article.author && (
        <span className="truncate text-xs text-ink-400">· {article.author}</span>
      )}
    </div>
  );
}

/**
 * The lead story. Two columns on desktop, stacked on mobile.
 *
 * `image_url` is nullable because most RSS feeds do not carry one — the
 * fallback is a tinted panel with the source name, not a broken image or a
 * stock photo that implies something the article does not say.
 */
function HeroArticle({ article, live, onSave }: {
  article: Article; live: boolean; onSave: (a: Article) => void;
}) {
  const Wrapper = live ? 'a' : 'div';
  return (
    <Wrapper
      {...(live ? {
        href: article.url, target: '_blank',
        rel: 'noopener noreferrer',
      } : {})}
      className={`group block overflow-hidden rounded-xl border border-ink-200 bg-white
                  ${live ? 'transition hover:border-brand-200 hover:shadow-sm' : ''}`}>
      <div className="grid md:grid-cols-2">
        <div className="order-2 flex flex-col justify-center gap-3 p-6 md:order-1 lg:p-8">
          <div className="flex items-start justify-between gap-3">
            <Meta article={article} />
            <SaveButton saved={article.saved} disabled={!live}
                        onClick={() => onSave(article)} />
          </div>
          <h2 className={`text-2xl font-semibold leading-tight tracking-tight
                          lg:text-3xl ${live ? 'group-hover:text-brand-700' : ''}`}>
            {article.title}
          </h2>
          {article.summary && (
            <p className="text-sm leading-relaxed text-ink-600 lg:text-base">
              {article.summary}
            </p>
          )}
          <InsightBox article={article} />
        </div>

        <div className="order-1 min-h-[200px] md:order-2 md:min-h-[280px]">
          {article.image_url ? (
            <img src={article.image_url} alt="" loading="lazy"
                 className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full w-full items-center justify-center
                            bg-brand-50 p-6">
              <span className="text-center text-sm font-medium text-brand-700/60">
                {article.source}
              </span>
            </div>
          )}
        </div>
      </div>
    </Wrapper>
  );
}

function ArticleCard({ article, live, onSave }: {
  article: Article; live: boolean; onSave: (a: Article) => void;
}) {
  const Wrapper = live ? 'a' : 'div';
  return (
    <Wrapper
      {...(live ? {
        href: article.url, target: '_blank',
        rel: 'noopener noreferrer',
      } : {})}
      className={`group flex h-full flex-col overflow-hidden rounded-xl border
                  border-ink-200 bg-white ${
        live ? 'transition hover:border-brand-200 hover:shadow-sm' : ''}`}>

      <div className="h-36 shrink-0">
        {article.image_url ? (
          <img src={article.image_url} alt="" loading="lazy"
               className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-ink-100">
            <span className="text-xs font-medium text-ink-400">{article.source}</span>
          </div>
        )}
      </div>

      <div className="flex flex-1 flex-col gap-2 p-4">
        <div className="flex items-start justify-between gap-2">
          <Meta article={article} />
          <SaveButton saved={article.saved} disabled={!live}
                      onClick={() => onSave(article)} />
        </div>
        {/* line-clamp so a long headline cannot make one card taller than its
            neighbours and break the grid's rhythm. */}
        <h3 className={`line-clamp-2 font-semibold leading-snug ${
          live ? 'group-hover:text-brand-700' : ''}`}>
          {article.title}
        </h3>
        {article.summary && (
          <p className="line-clamp-3 text-sm text-ink-600">{article.summary}</p>
        )}

        {/* One line on a card, the full box on the hero — a card is a
            headline, not a briefing. */}
        {(article.matches?.length ?? 0) > 0 && (
          <p className="mt-auto rounded-md bg-brand-50 px-2.5 py-1.5 text-xs
                        text-brand-700">
            Touches <strong>{article.matches[0]!.trade_label}</strong> —{' '}
            <span className="nums">{fmt(article.matches[0]!.contractors)}</span>{' '}
            in your list
          </p>
        )}
      </div>
    </Wrapper>
  );
}
