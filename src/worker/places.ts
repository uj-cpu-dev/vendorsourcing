import type { RawPlace } from './filters.js';

/**
 * Google Places API (New) client.
 *
 * The field mask is v3's, verbatim (L85). Every field in it below the
 * Essentials tier pushes the whole request to the ENTERPRISE SKU — rating,
 * userRatingCount, nationalPhoneNumber and websiteUri all do. That is why the
 * free allowance is 1,000/month and not 5,000: the CLI's own message at L1063
 * quotes the Pro number and is wrong by 5x.
 *
 * Do not add fields casually. Do not remove them either — the filters need
 * rating and reviews, the crawler needs websiteUri, and the CSV needs the phone.
 */
export const PLACES_ENDPOINT = 'https://places.googleapis.com/v1/places:searchText';

export const FIELD_MASK = [
  'places.id',
  'places.displayName',
  'places.formattedAddress',
  'places.nationalPhoneNumber',
  'places.websiteUri',
  'places.rating',
  'places.userRatingCount',
  'places.businessStatus',
  'places.addressComponents',
  'nextPageToken',
].join(',');

export interface PlacesPage {
  places: RawPlace[];
  nextPageToken: string;
  /** Set only for configuration errors. Fatal: stop the job, do not retry. */
  fatal?: string;
}

/** Injectable so tests never touch the network. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * v3 L557 decodes the three ways a key is misconfigured into something
 * actionable. Ported verbatim — these messages saved us real time on Day 1 and
 * they belong in the job's error field, not just a console.
 */
function explain(detail: string): string {
  const low = detail.toLowerCase();
  if (low.includes('are blocked') || low.includes('restricted')) {
    return `${detail}\n\n  Your key's API restrictions do not include Places API (New).\n` +
      `  Credentials > your key > API restrictions. "Places API" and\n` +
      `  "Places API (New)" are separate entries — tick the (New) one.`;
  }
  if (low.includes('has not been used') || low.includes('disabled')) {
    return `${detail}\n\n  Enable it: Library > "Places API (New)" > Enable.\n` +
      `  The service name should read places.googleapis.com`;
  }
  if (low.includes('billing')) {
    return `${detail}\n\n  Billing is not linked to this Google Cloud project.`;
  }
  if (low.includes('referer') || low.includes('referrer')) {
    return `${detail}\n\n  Set Application restrictions to "None" — this is a\n` +
      `  server-to-server call and a referrer rule rejects it.`;
  }
  return detail;
}

export interface SearchOptions {
  apiKey: string;
  pageToken?: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  /** v3 uses Retry(total=3, backoff_factor=1.5) on 429/5xx. */
  maxRetries?: number;
  onRetry?: (attempt: number, why: string) => void;
}

export async function searchText(query: string, opts: SearchOptions): Promise<PlacesPage> {
  const doFetch = opts.fetchFn ?? (globalThis.fetch as FetchLike);
  const maxRetries = opts.maxRetries ?? 3;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  const body: Record<string, unknown> = { textQuery: query, pageSize: 20 };
  if (opts.pageToken) body['pageToken'] = opts.pageToken;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let res: Response;
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        res = await doFetch(PLACES_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': opts.apiKey,
            'X-Goog-FieldMask': FIELD_MASK,
          },
          body: JSON.stringify(body),
          signal: ctl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      // Network failure. v3 warns and returns empty rather than aborting the
      // whole run — one flaky town should not lose the other twenty.
      if (attempt === maxRetries) return { places: [], nextPageToken: '' };
      opts.onRetry?.(attempt + 1, (err as Error).message);
      await sleep(1500 * Math.pow(1.5, attempt));
      continue;
    }

    // Configuration errors are fatal: retrying a bad key just burns time.
    if (res.status === 400 || res.status === 403) {
      let detail = '';
      try {
        const j = (await res.json()) as { error?: { message?: string } };
        detail = j.error?.message ?? '';
      } catch {
        detail = (await res.text().catch(() => '')).slice(0, 400);
      }
      return { places: [], nextPageToken: '', fatal: explain(detail || `HTTP ${res.status}`) };
    }

    if (res.status === 429 || res.status >= 500) {
      if (attempt === maxRetries) return { places: [], nextPageToken: '' };
      opts.onRetry?.(attempt + 1, `HTTP ${res.status}`);
      // v3 sleeps 5s flat on 429; exponential is strictly better behaviour
      // toward Google and costs nothing.
      await sleep(res.status === 429 ? 5000 * (attempt + 1) : 1500 * Math.pow(1.5, attempt));
      continue;
    }

    if (!res.ok) return { places: [], nextPageToken: '' };

    const data = (await res.json()) as { places?: RawPlace[]; nextPageToken?: string };
    return { places: data.places ?? [], nextPageToken: data.nextPageToken ?? '' };
  }

  return { places: [], nextPageToken: '' };
}

/**
 * Fetch up to maxPages for one query.
 *
 * EVERY PAGE IS A SEPARATELY BILLED CALL. maxPages=3 triples the cost of a
 * sweep. It returns pagesUsed so the caller can charge the budget for what was
 * actually spent rather than what was planned.
 */
export async function searchAllPages(
  query: string,
  maxPages: number,
  opts: SearchOptions,
): Promise<{ places: RawPlace[]; pagesUsed: number; fatal?: string }> {
  const out: RawPlace[] = [];
  let token = '';
  let pages = 0;

  for (let i = 0; i < maxPages; i++) {
    const page = await searchText(query, { ...opts, pageToken: token });
    pages++;
    if (page.fatal) return { places: out, pagesUsed: pages, fatal: page.fatal };
    out.push(...page.places);
    if (!page.nextPageToken) break;
    token = page.nextPageToken;
    await sleep(250); // v3 PLACES_DELAY
  }

  return { places: out, pagesUsed: pages };
}
