-- ============================================================================
-- 021  Market news — feed registry and article cache
--
-- Feeds are ROWS, not constants. Adding Realtor.com or a state association
-- feed should be an INSERT, not a deploy — and when a publisher changes their
-- URL (which they do), someone who is not a developer needs to be able to fix
-- it.
--
-- Articles are shared across the whole organisation, not per user: everyone
-- reads the same market. Only the bookmark in 2.3 is personal.
-- ============================================================================

create table news_feeds (
  id          uuid primary key default gen_random_uuid(),
  -- NULL org = available to every tenant. Same pattern as `trades`.
  org_id      uuid references organisations(id) on delete cascade,
  source      text not null,              -- display name: "NAR", "Redfin"
  url         text not null,
  homepage    text,
  active      boolean not null default true,
  -- Politeness, per feed. Publishers differ in how often they update and how
  -- much they mind being polled.
  poll_minutes integer not null default 60 check (poll_minutes >= 15),

  -- Conditional-request state. Sending these back means a publisher who has
  -- nothing new answers 304 with no body — bandwidth we do not use and load
  -- we do not put on their servers.
  etag         text,
  last_modified text,

  last_fetch_at   timestamptz,
  last_success_at timestamptz,
  last_status     integer,
  last_error      text,
  consecutive_failures integer not null default 0,
  created_at   timestamptz not null default now(),
  unique (org_id, url)
);

comment on column news_feeds.consecutive_failures is
  'Backs off a broken feed rather than retrying it every hour forever. See
   news_feeds_due().';

create table news_articles (
  id           uuid primary key default gen_random_uuid(),
  feed_id      uuid references news_feeds(id) on delete set null,
  org_id       uuid references organisations(id) on delete cascade,

  -- The dedupe key. RSS <guid> is the publisher's own identifier and is
  -- stable across edits; the URL is the fallback when a feed omits it.
  -- Hashed so the unique index does not have to cope with a 2 kB tracking URL.
  guid_hash    text not null,

  title        text not null,
  summary      text,
  url          text not null,
  image_url    text,
  source       text not null,
  author       text,
  published_at timestamptz not null,
  fetched_at   timestamptz not null default now(),
  topics       text[] not null default '{}',

  -- Task 2.3. Nullable and unused until then.
  insight      text,
  insight_at   timestamptz,

  unique (org_id, guid_hash)
);

-- The feed is read newest-first, always. This index is the whole query plan.
create index news_articles_recent_idx
  on news_articles (org_id, published_at desc);
create index news_articles_source_idx
  on news_articles (org_id, source, published_at desc);

-- ------------------------------------------------------------- which feeds
-- Due for a poll, with exponential backoff on failure so a dead URL is
-- retried in an hour, then two, then four — rather than every hour forever.
create or replace function news_feeds_due()
returns setof news_feeds
language sql stable as $$
  select f.* from news_feeds f
   where f.active
     and (f.last_fetch_at is null
          or f.last_fetch_at < now()
             - (f.poll_minutes * least(power(2, f.consecutive_failures), 24))
               * interval '1 minute')
   order by f.last_fetch_at asc nulls first
$$;

create or replace function record_feed_fetch(
  p_feed uuid, p_status int, p_etag text default null,
  p_last_modified text default null, p_error text default null
) returns void
language sql as $$
  update news_feeds set
    last_fetch_at = now(),
    last_status   = p_status,
    -- 304 Not Modified is a SUCCESS: the publisher confirmed nothing changed.
    last_success_at = case when p_error is null then now() else last_success_at end,
    last_error    = p_error,
    consecutive_failures = case when p_error is null then 0
                                else consecutive_failures + 1 end,
    -- Only overwrite validators on a 200 — a 304 carries no new ones, and
    -- clearing them would defeat the next conditional request.
    etag          = case when p_status = 200 then p_etag else etag end,
    last_modified = case when p_status = 200 then p_last_modified else last_modified end
  where id = p_feed
$$;

-- ------------------------------------------------------------ upsert an item
-- Returns true when the row is NEW, so the worker can log "12 new" rather
-- than "247 seen".
create or replace function upsert_article(
  p_org uuid, p_feed uuid, p_guid_hash text, p_title text, p_summary text,
  p_url text, p_image text, p_source text, p_author text,
  p_published timestamptz, p_topics text[]
) returns boolean
language plpgsql as $$
declare v_new boolean;
begin
  insert into news_articles (org_id, feed_id, guid_hash, title, summary, url,
                             image_url, source, author, published_at, topics)
  values (p_org, p_feed, p_guid_hash, p_title, p_summary, p_url,
          p_image, p_source, p_author, p_published, coalesce(p_topics, '{}'))
  on conflict (org_id, guid_hash) do update
     -- Publishers edit headlines and fix typos after publishing. Take the
     -- update, but NEVER move published_at — that would resurface a
     -- week-old story at the top of the page.
     set title = excluded.title,
         summary = excluded.summary,
         url = excluded.url,
         image_url = coalesce(excluded.image_url, news_articles.image_url),
         topics = excluded.topics
  returning (xmax = 0) into v_new;
  return v_new;
end $$;

-- --------------------------------------------------------------- retention
-- News has a shelf life and this table would otherwise grow forever.
create or replace function prune_articles(p_days int default 90)
returns integer
language plpgsql as $$
declare v_n int;
begin
  delete from news_articles
   where published_at < now() - (p_days * interval '1 day')
     -- Keep anything with an advisor insight attached: we paid an LLM for it.
     and insight is null;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- --------------------------------------------------------------------- RLS
alter table news_feeds    enable row level security;
alter table news_articles enable row level security;

create policy feeds_read on news_feeds for select to app
  using (org_id is null or org_id = current_org_id());
create policy articles_read on news_articles for select to app
  using (org_id is null or org_id = current_org_id());

grant select on news_feeds, news_articles to app;
-- Writes are the worker's job, on the owner connection. The API only reads.

-- ------------------------------------------------------------------- seeds
-- The three named in the brief. Global rows (org_id NULL) so every tenant
-- gets them without duplication.
insert into news_feeds (org_id, source, url, homepage, poll_minutes) values
  (null, 'NAR',
   'https://www.nar.realtor/newsroom/rss',
   'https://www.nar.realtor/newsroom', 120),
  (null, 'Redfin',
   'https://www.redfin.com/news/feed/',
   'https://www.redfin.com/news/data-center/', 120),
  (null, 'Zillow Research',
   'https://www.zillow.com/research/feed/',
   'https://www.zillow.com/research/', 180)
on conflict (org_id, url) do nothing;

-- --------------------------------------------------------- api view + grants
create or replace view news_feed_health with (security_invoker = on) as
select f.id, f.source, f.url, f.homepage, f.active, f.poll_minutes,
       f.last_fetch_at, f.last_success_at, f.last_status, f.last_error,
       f.consecutive_failures,
       (select count(*)::int from news_articles a where a.feed_id = f.id) as articles
  from news_feeds f;

grant select on news_feed_health to app;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('news_feeds_due','record_feed_fetch',
                                'upsert_article','prune_articles')
  loop execute format('revoke all on function %s from public, app', r.sig); end loop;
end $$;
