-- ============================================================================
-- 022  Save for later, and the Advisor Insight box
--
-- The insight box is NOT generated prose. It is a keyword match against our
-- own data, rendered as a statement of fact:
--
--   "Mentions roofing. You have 12 roofers in ND, 9 with an email address."
--
-- That is worth more than an LLM paragraph and costs nothing. It is also
-- checkable: every number in it links to a filter that shows the rows it came
-- from, so nobody has to trust it. A generated summary of an article we only
-- have 400 characters of would be an invitation to quote something the
-- article does not say.
--
-- Bookmarks are per USER, not per org. Everything else in this system is
-- shared deliberately; what you personally meant to read later is not.
-- ============================================================================

create table news_bookmarks (
  user_id    uuid not null references users(id) on delete cascade,
  article_id uuid not null references news_articles(id) on delete cascade,
  note       text,
  created_at timestamptz not null default now(),
  primary key (user_id, article_id)
);

create index news_bookmarks_user_idx on news_bookmarks (user_id, created_at desc);

alter table news_bookmarks enable row level security;

-- Your own bookmarks, nobody else's — not even an admin's.
create policy bookmarks_own on news_bookmarks for all to app
  using (user_id = app_user_id())
  with check (user_id = app_user_id());

grant select, insert, update, delete on news_bookmarks to app;

-- ------------------------------------------------------------- keywords
-- What words in an article mean "this is about a trade we source".
--
-- A table, not a regex in code: the vocabulary is domain knowledge that
-- changes, and adding "gutter" should not need a deploy.
create table news_keywords (
  id       uuid primary key default gen_random_uuid(),
  keyword  text not null,
  -- NULL trade = a general market topic rather than a specific trade.
  trade_label text,
  unique (keyword)
);

alter table news_keywords enable row level security;
create policy keywords_read on news_keywords for select to app using (true);
grant select on news_keywords to app;

-- Seeded against the 20 trades in 010_seed.sql, plus the words publishers
-- actually use. "HVAC" appears in trade names; "furnace" appears in headlines.
insert into news_keywords (keyword, trade_label) values
  ('roof',            'roofer'),
  ('roofing',         'roofer'),
  ('storm damage',    'roofer'),
  ('hail',            'roofer'),
  ('hvac',            'hvac'),
  ('furnace',         'hvac'),
  ('air conditioning','hvac'),
  ('heat pump',       'hvac'),
  ('plumb',           'plumber'),
  ('water heater',    'plumber'),
  ('electric',        'electrician'),
  ('wiring',          'electrician'),
  ('solar',           'electrician'),
  ('landscap',        'landscaper'),
  ('lawn',            'landscaper'),
  ('paint',           'painter'),
  ('remodel',         'handyman'),
  ('renovation',      'handyman'),
  ('repair',          'handyman'),
  ('flooring',        'flooring'),
  ('window',          'window'),
  ('siding',          'siding'),
  ('concrete',        'concrete'),
  ('fence',           'fencing'),
  ('pest',            'pest control'),
  ('cleaning',        'house cleaning'),
  -- Market topics with no specific trade behind them.
  ('mortgage rate',   null),
  ('interest rate',   null),
  ('home sales',      null),
  ('inventory',       null),
  ('median price',    null),
  ('rent',            null),
  ('foreclosure',     null),
  ('construction',    null),
  ('permit',          null)
on conflict (keyword) do nothing;

-- ------------------------------------------------------------- the insight
-- Which of OUR trades an article touches, and what we hold in each.
--
-- Matching is a plain ILIKE over title + summary. Deliberately dumb: a
-- cleverer matcher that is wrong 10% of the time is worse than a simple one
-- whose mistakes are obvious, because every match here is presented as a fact.
create or replace function article_matches(p_org uuid, p_article uuid)
returns table (trade_label text, contractors int, contactable int, keyword text)
language sql stable as $$
  with a as (
    select coalesce(title,'') || ' ' || coalesce(summary,'') as haystack
      from news_articles where id = p_article
  ), hits as (
    select distinct on (k.trade_label)
           k.trade_label, k.keyword
      from news_keywords k, a
     where k.trade_label is not null
       and a.haystack ilike '%' || k.keyword || '%'
     order by k.trade_label, length(k.keyword) desc   -- prefer the specific match
  )
  select h.trade_label,
         (select count(*)::int from vendors v
            join trades tr on tr.id = v.trade_id
           where v.org_id = p_org and v.qualified and tr.label = h.trade_label),
         (select count(distinct ve.vendor_id)::int
            from vendor_emails ve
            join vendors v on v.id = ve.vendor_id
            join trades tr on tr.id = v.trade_id
           where v.org_id = p_org and v.qualified and ve.mx_valid
             and tr.label = h.trade_label),
         h.keyword
    from hits h
   -- Only worth saying if we actually hold contractors in that trade.
   where exists (select 1 from vendors v join trades tr on tr.id = v.trade_id
                  where v.org_id = p_org and v.qualified and tr.label = h.trade_label)
   order by 2 desc
$$;

/**
 * General market topics an article touches, whether or not we hold the trade.
 */
create or replace function article_topics(p_article uuid)
returns text[]
language sql stable as $$
  select coalesce(array_agg(distinct k.keyword order by k.keyword), '{}')
    from news_keywords k, news_articles a
   where a.id = p_article
     and k.trade_label is null
     and (coalesce(a.title,'') || ' ' || coalesce(a.summary,'')) ilike '%' || k.keyword || '%'
$$;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure::text sig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public'
              and p.proname in ('article_matches','article_topics')
  loop execute format('grant execute on function %s to app', r.sig); end loop;
end $$;

-- The `insight` column from 021 held an LLM paragraph we decided not to buy.
-- Repurposed as a manual note: someone can write a house view on an article
-- and it survives the 90-day prune, same as before.
comment on column news_articles.insight is
  'Optional hand-written house view. NOT generated — we deliberately do not
   run an LLM over articles we only hold 400 characters of. The automatic
   insight box comes from article_matches() instead, which states facts about
   our own contractor data rather than summarising someone else''s reporting.';
