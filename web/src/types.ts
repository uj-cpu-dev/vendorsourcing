/** Shapes returned by the API. Kept in one file so a route change breaks
 *  compilation in an obvious place rather than at runtime in a screen. */

export interface Usage {
  month: string;
  queries: { used: number; budget: number; remaining: number };
  emails: {
    companies: number;      // contactable contractors — what the target counts
    addresses: number;      // individual verified addresses
    target: number;
    projected_month_end: number;
  };
  queue: { town_trades_pending: number; sites_to_crawl: number };
}

export interface CoverageLine {
  input: string;
  new_towns: number;
  new_town_trades: number;
  queries: number;
  months_of_free_budget: string;
  cost_if_rushed: string;
}

export interface CoverageEstimate {
  resolved: CoverageLine[];
  unresolved: string[];
  totals: {
    new_towns: number;
    new_town_trades: number;
    queries: number;
    cost_if_rushed: number;
    months_of_free_budget: number;
    budget_remaining_this_month: number;
  };
}

export interface CoverageResult {
  added: { input: string; towns: number }[];
  unresolved: string[];
  pending_town_trades: number;
}

export interface StateCoverage {
  state_code: string;
  towns: string;
  town_trades: string;
  searched: string;
  vendors: string;
  companies_with_email: string;
  addresses: string;
  queries_spent: string;
}

export interface Town {
  id: string;
  city: string;
  state_code: string;
  allowed_states: string[];
  population: number | null;
  property_count: number;
  priority: string;
  zip_count: number;
  town_trades: number;
  pending: number;
  deferred: number;
  done: number;
  skipped: number;
  vendors: number;
  queries_spent: number;
}

export interface TownTrade {
  trade_id: string;
  label: string;
  status: string;
  templates_used: number;
  queries_spent: number;
  qualified_found: number;
  last_searched_at: string | null;
  error: string | null;
  vendors: number;
  contactable: number;
}

export interface Paged<T> { rows: T[]; total: number }

export interface SweepEstimate {
  matching: number;
  per_town_trade: number;
  queries: number;
}

export interface JobDetailRow {
  job_town_trade_id: string;
  status: string;
  templates_run: number;
  queries_spent: number;
  places_returned: number;
  qualified: number;
  error: string | null;
  finished_at: string | null;
  town_id: string;
  city: string;
  state_code: string;
  trade_id: string;
  trade: string;
  vendors_now: number;
}

export interface Vendor {
  id: string;
  name: string;
  trade_label: string | null;
  /** Stable trade identifier. Drives the colour coding — the label is
   *  localised, so a colour keyed on it would change with the country. */
  trade_key: string | null;
  town_city: string | null;
  town_state: string | null;
  state: string | null;
  city: string | null;
  phone: string | null;
  website: string | null;
  domain: string | null;
  rating: string | null;
  reviews: number | null;
  qualified: boolean;
  reject_reason: string | null;
  address: string | null;
  best_email: string | null;
  best_email_rank: number | null;
  best_email_confidence: 'HIGH' | 'MEDIUM' | 'LOW' | null;
  best_email_kind: string | null;
  best_email_source: string | null;
  outreach_status: string | null;
  date_contacted: string | null;
  bid_amount: string | null;
  notes: string | null;
  created_at: string;
}

/** One address we hold for a contractor. The drawer lists them all. */
export interface VendorEmail {
  address: string;
  kind: string | null;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW' | null;
  source_url: string | null;
  mx_valid: boolean | null;
  rank_score: number | null;
}

/** An append-only record of what happened to a contractor. Migration 028. */
export interface Activity {
  id: number;
  kind: 'status' | 'note';
  from_status: string | null;
  to_status: string | null;
  note: string | null;
  actor: string;
  at: string;
}

export interface VendorDetail extends Vendor {
  emails: VendorEmail[];
  activity: Activity[];
}

export interface BoardCount { status: string; n: number }

/** One month of spend against return. See migration 029. */
export interface SeriesPoint {
  month: string;            // 'YYYY-MM'
  queries: number;
  vendors_found: number;
  contactable: number;
}

export interface TradeMix {
  trade_key: string;
  label: string;
  found: number;
  contactable: number;
}

export interface Insights {
  series: SeriesPoint[];
  trades: TradeMix[];
}

/** A dashboard sticky note. Org-wide — see migration 030. */
export interface Note {
  id: string;
  body: string;
  colour: 'yellow' | 'teal' | 'coral' | 'violet';
  done_at: string | null;
  author: string;
  created_at: string;
}

/**
 * One row of the org-wide activity feed.
 *
 * `vendor_id` and `vendor` are null for org-level events — a search finishing
 * belongs to the account, not to a contractor. `title`/`detail` are set for
 * those; the older per-vendor kinds still carry from_status/to_status/note.
 */
export interface FeedItem extends Omit<Activity, 'kind'> {
  kind: 'status' | 'note' | 'search' | 'news' | 'worker';
  vendor_id: string | null;
  vendor: string | null;
  title: string | null;
  detail: string | null;
}

export interface StateCatalogRow {
  state_code: string;
  towns_available: number;
  towns_covered: number;
  population: string;
}

export interface StateEstimate {
  state: string;
  added?: number;
  new_towns: number;
  new_town_trades: number;
  queries: number;
  months_of_free_budget: string;
  cost_if_rushed: string;
}

/**
 * Yield measured from our own data. Every rate is nullable: before anything
 * has been searched there is no honest number to show, and a null renders as
 * "not measured yet" rather than as a confident guess.
 */
export interface MeasuredYield {
  searched: number;
  vendors: number;
  crawled: number;
  contactable: number;
  vendors_per_town_trade: string | null;
  publish_rate: string | null;
  emails_per_town_trade: string | null;
}

/**
 * What POST /api/jobs/estimate returns. Nothing here is written or spent;
 * it is the price tag on the form as it currently stands.
 */
export interface Estimate {
  /** Null when nothing was typed, or when what was typed did not resolve. */
  resolved_city: string | null;
  resolved_region: string | null;
  /** False only when a location WAS given and could not be found. */
  location_ok: boolean;
  new_towns: number;
  existing_town_trades: number;
  new_town_trades: number;
  total_town_trades: number;
  /** Queries one town-trade costs: templates x pages. */
  per_town_trade: number;
  queries: number;
  /**
   * What would ACTUALLY run once the target and the budget are applied.
   * Computed server-side by the same function the start uses, so the number
   * on screen and the number spent cannot drift apart.
   */
  planned_searches: number;
  planned_queries: number;
  capped_by: 'target' | 'budget' | 'nothing';
  budget: {
    used: number;
    budget: number;
    remaining: number;
    /** Where Google stops being free. Beyond this, queries are billed. */
    free_tier: number;
    free_remaining: number;
  };
  /** Null until at least one search has completed — see measured_yield. */
  yield_per_search: string | null;
  yield_sample: number;
  cost_per_query_usd: number;
}

export interface StartedSearch {
  job_id: string;
  new_towns: number;
  searches: number;
  queries_granted: number;
  capped_by: 'target' | 'budget' | 'nothing';
}

export interface ThresholdRow {
  min_reviews: number;
  vendors_at_bar: string;
  crawlable: string;
}

export interface Job {
  id: string;
  status: 'pending' | 'running' | 'complete' | 'failed' | 'cancelled';
  kind: string;
  templates: number;
  max_pages: number;
  queries_granted: number;
  queries_spent: number;
  emails_verified: number;
  sites_crawled: number;
  counts: Record<string, number>;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  town_trades?: number;
  /** Town-trades actually searched. Excludes 'skipped' — see the cancel path. */
  completed?: number;
  skipped?: number;
  remaining?: number;
}

export interface JobTownTrade {
  city: string;
  state_code: string;
  trade: string;
  status?: string;
  qualified: number;
  places_returned: number;
  queries_spent: number;
  finished_at?: string | null;
}

export interface JobProgressEvent extends Job {
  done: number;
  skipped: number;
  total: number;
  recent: JobTownTrade[];
}

export interface Trade {
  id: string;
  /** Stable identifier. Never localised — display `label` instead. */
  trade_key: string;
  label: string;
  aliases?: string[];
  active: boolean;
  sort_order: number;
  query_templates: string[];
  is_override?: boolean;
  queued: number;
}

/**
 * A country the account can operate in.
 *
 * `geonames_ready` is the honest bit: trade names localise immediately, but
 * postcode lookup needs that country's GeoNames data loaded (Task 3.2). The
 * picker shows the difference rather than letting someone select Germany and
 * wonder why coverage will not resolve.
 */
export interface Country {
  code: string;
  name: string;
  postcode_label: string;
  postcode_example: string;
  region_label: string;
  currency: string;
  geonames_ready: boolean;
  active: boolean;
  selected: boolean;
}

export interface WorkerStatus {
  /** The process is answering. False means genuinely gone (90s of silence). */
  alive: boolean;
  /** Answering, but nothing has moved for five minutes. Amber, not red — see
   *  migration 033. `alive && stalled` is a real and common state. */
  stalled: boolean;
  state: 'idle' | 'sweeping' | 'crawling' | 'stopping' | 'never_started';
  beat_at?: string;
  started_at?: string;
  progress_at?: string;
  hostname?: string;
  note?: string | null;
  current_job?: string | null;
  seconds_since_beat: number | null;
  seconds_since_progress?: number | null;
  uptime_seconds?: number | null;
  queue?: { searches: number; sites_to_crawl: number };
  hint?: string;
}

export interface SearchSummary {
  id: string;
  status: Job['status'];
  created_at: string;
  finished_at: string | null;
  templates: number;
  queries_spent: number;
  created_by_name: string | null;
  town_trades: number;
  completed: number;
  vendors: number;
  contactable: number;
  states: string | null;
}

/**
 * A news article.
 *
 * Defined now, in Task 2.1, to match exactly what the RSS ingestion in Task
 * 2.2 will store — so connecting real feeds is a data-source swap rather than
 * a component rewrite. Every field maps to something RSS/Atom actually gives
 * us: `summary` is <description>, `image_url` is the enclosure or og:image,
 * both of which are frequently absent, hence nullable.
 */
/**
 * A trade an article touches, and what we actually hold in it.
 *
 * Every number here is a fact about our own contractor table, not a summary
 * of the article — which is why the insight box can state it plainly and link
 * to the rows it came from.
 */
export interface ArticleMatch {
  trade_label: string;
  contractors: number;
  contactable: number;
  keyword: string;
}

export interface Article {
  id: string;
  title: string;
  summary: string | null;
  url: string;
  image_url: string | null;
  source: string;          // "NAR", "Redfin", "Zillow Research"
  source_url: string | null;
  author: string | null;
  published_at: string;
  fetched_at: string;
  topics: string[];
  saved: boolean;
  /** Optional hand-written house view. Never generated. */
  insight: string | null;
  /** Trades we hold that this article mentions. */
  matches: ArticleMatch[];
  /** General market topics — "mortgage rate", "inventory". */
  market_topics: string[];
  /** Present only on /api/news/saved. */
  note?: string | null;
  saved_at?: string;
}
