# Hitting 1,000 emails/month at (near) zero Google cost

---

## 1. The $651 was the price of impatience, not the price of the data

$651 was the whole national harvest **crammed into one month** — 19,600 queries
against a 1,000-query free allowance, so 18,600 of them billable.

**The free tier is 1,000 Enterprise calls per SKU per month, and it resets on
the 1st. Forever.** Not a one-off credit. So the same work, paced at ≤1,000
queries a month, costs **$0** — indefinitely.

Your instinct was right and my framing was wrong. I priced a sprint when you
needed a subscription.

---

## 2. The counter-intuitive lever: fewer query templates, not more

Your CLI runs **seven** phrasings per town-trade (`build_queries`, L172). Seven
phrasings of "plumber in Enumclaw WA" in a town of 12,000 return **almost the
same twenty businesses**. Those templates were written for recall in a dense
market; in a small town they're mostly buying you duplicates.

Every duplicate is a billed call that yields nothing.

Since your budget is **queries**, not towns, cutting templates multiplies how
many town-trades you can cover per month:

| templates | town-trades/month | emails/month | vs 1,000 target |
|---|---|---|---|
| 7 (your CLI today) | 143 | 429 | short |
| 5 | 200 | 588 | short |
| 4 | 250 | 712 | short |
| 3 | 333 | 920 | just short |
| **2** | **500** | **1,275** | **meets it** |
| 1 | 1,000 | 2,100 | meets it, twice over |

*(Assumes 6 qualified vendors per town-trade at full recall, ~half publishing
an email per your L599 note, and a recall curve where 1 template finds ~70% of
a town's contractors, 2 finds ~85%, 3 finds ~92%.)*

**Run two templates. Get ~1,275 emails a month. Pay Google nothing.**

You lose roughly 15% of each town's contractors by not running all seven — but
you cover **3.5× more towns** with the same budget, so total output nearly
triples. And the 15% isn't gone, it's deferred: see §5.

---

## 3. Runway

Your footprint is ~140 regions. With ~10-town metro rings and 20 trades:

- **28,000 town-trades total**
- At 2 templates, 500/month → **4.7 years** before you run out
- At 3 templates, 333/month → 7 years
- Total addressable: **~84,000 emails**

The deliverable is sustainable for years, not months. My earlier "8.4 months"
assumed 14 towns and 6 trades — wrong inputs, wrong conclusion.

---

## 4. The bill

| | Google | AWS | total/month |
|---|---|---|---|
| **Free tier, 2 templates** (~1,275 emails) | $0.00 | $32.43 | **$32.43** |
| +250-query buffer (~1,594 emails) | $8.75 | $32.43 | $41.18 |
| +500-query buffer (~1,912 emails) | $17.50 | $32.43 | $49.93 |

**Recommendation: budget $41/month.** The extra $8.75 buys a 25% buffer so a
bad month — thin towns, a re-run, a mistake — doesn't blow the deliverable.
Being $9 over budget beats missing a work target.

Year one: **~$300 after your $200 AWS credits.**

---

## 5. What we build to make this run itself

Three additions to the plan. All small.

**A monthly quota scheduler.** The worker checks queries used this calendar
month, picks the next *never-searched* (town, trade) pairs ordered by
`property_count DESC`, and stops at the budget. Critical detail: **it must never
re-search a town-trade** — Google charges the same for identical results, and
your `place_id` dedup would silently throw them away. One `job_towns` lookup.

**A deferred-depth queue.** Each `job_town` records which templates ran. Towns
searched at 2 templates go on a revisit list; when the footprint is exhausted —
or in a month where you're ahead of target — the worker runs templates 3–7 on
the highest-value towns and recovers the missing 15%. Nothing is permanently
lost by going shallow first.

**A deliverable dashboard.** Emails this month against the 1,000 target,
queries used against the 1,000 free allowance, projected month-end. So you
know on the 12th whether you're on track, not on the 30th.

---

## 6. The two numbers this rests on, and how we check them

Everything above depends on two estimates, and I want to be plain that one of
them is mine, not measured:

- **6 qualified vendors per town-trade.** Mine. Derived from town sizes and
  your 4.3★/25-review bar.
- **The recall curve** (1 template ≈ 70%, 2 ≈ 85%). Also mine.

The Day-8 pilot measures both directly: run all 7 templates on ~20 town-trades,
then compute how much of the final vendor set each template found on its own.
That's a couple of hours and it sets the dial for the next five years.

**Sensitivity — this is why the plan is robust:**

| if actual yield is… | at 2 templates | at 1 template |
|---|---|---|
| 4 per town-trade | 850/month (short) | **1,400/month** |
| 6 (my estimate) | **1,275/month** | 2,100/month |
| 8 | 1,700/month | 2,800/month |

If the pilot comes back worse than I've assumed, **drop to one template** and
you still clear 1,000. The template count is a dial we turn after measuring,
not a decision we have to get right now.

---

## 7. One thing to watch

You mentioned reaching outside the ZIP, which is fine and necessary — but it
means each month's towns are further from your homes than the last. Ordering by
`property_count DESC` front-loads the useful ones: month one is contractors
near where you actually hold houses, month thirty is the outer ring.

The 1,000/month number is satisfied either way. It's just worth knowing that
the *usefulness* of a lead declines over the run even though the count doesn't,
so if reps start saying leads are too far away in year two, that's expected
rather than a fault. Worth a coverage view alongside the volume metric so you
can show both.
