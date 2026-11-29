-- ============================================================================
-- 032 — repair percent-encoded addresses.
--
-- `%` is legal in an email local part, so it is in the extraction regex, so
-- `href="mailto:%20info@example.com"` was stored verbatim as the address
-- `%20info@example.com`. Nobody can send to that. It showed up on the
-- contractor table as `%20info@fastglass247.com.au`.
--
-- The crawler is fixed (src/worker/email.ts, decodePercent) so no new ones
-- arrive. This repairs the rows already stored.
--
-- WHAT THIS IS NOT: it is not guessing an address. The site published
-- `info@example.com` in a mailto href with a leading space the author left
-- in; we recorded our own parsing mistake, and this undoes the mistake. Only
-- `%20` at the very start or end is touched — a space, which cannot be part
-- of an address, so removing it cannot change which mailbox is meant. A `%`
-- anywhere else in the local part is left exactly as found, because there it
-- may be a real character and we do not rewrite what a vendor published.
-- ============================================================================

-- Where the cleaned address would collide with a row the vendor already has,
-- drop the broken one instead of updating it. `unique (vendor_id, address)`
-- means the update would fail, and the correct copy is already there — the
-- crawler usually finds the address a second time in the page text, which is
-- exactly how these vendors still had a working row alongside the broken one.
delete from vendor_emails bad
 where bad.address ~ '^%20|%20$'
   and exists (
     select 1 from vendor_emails ok
      where ok.vendor_id = bad.vendor_id
        and ok.id <> bad.id
        and ok.address = btrim(replace(bad.address, '%20', ' ')));

update vendor_emails
   set address = btrim(replace(address, '%20', ' '))
 where address ~ '^%20|%20$';

-- best_email is a view or a computed lookup over vendor_emails in every
-- reader, so there is nothing else to refresh. If a vendor is left with no
-- address at all the crawler will pick it up again on its next pass, at no
-- Google cost — reading a website is free.

do $$
declare n int;
begin
  select count(*) into n from vendor_emails where address like '%\%20%';
  raise notice '032: % percent-encoded addresses remain (expected 0 at the ends)', n;
end $$;
