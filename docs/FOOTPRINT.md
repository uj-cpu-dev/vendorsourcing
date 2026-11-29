# Your 14 towns — what they actually yield

---

## 1. First, the $139 was not the AWS bill

$139/year is the **saving** from running Postgres in Docker instead of RDS.
The bill itself:

| | |
|---|---|
| AWS, Docker-on-EC2 | **$32.43/month → $389/year** |
| less $200 signup credits (first 6 months) | |
| **Net cash, year one** | **≈ $189** |
| Year two onward | $389/year |
| Google Places, one-time harvest | $0 – $651 depending on scope (below) |

So the whole thing runs for **under $400 a year**, which is cheaper than the
$139 figure implied to you, not more expensive. That part is good news.

---

## 2. I can't guarantee 1,000 verified emails a month

Not from this footprint, and not because of anything about the tool. Here is
the arithmetic on the list you sent.

Your 14 towns are small-to-mid — roughly 12,000 to 50,000 people. Your quality
bar (**4.3 stars AND 25+ reviews**) is strict in a market that size. In
Enumclaw WA you will not find twelve plumbers clearing 25 reviews; you'll find
three or four. So I've dropped the yield assumption from 12 qualified per
town-trade to **6**, which I think is still slightly generous.

| scope | queries | Google $ | emails, **one time** |
|---|---|---|---|
| 14 towns, your 6 trades | 588 | **$0** (inside free tier) | **~250** |
| 14 towns, 20 trades | 1,960 | $34 | ~840 |
| metro rings (~10 towns each), 6 trades | 5,880 | $171 | ~2,520 |
| metro rings, 20 trades | 19,600 | $651 | **~8,400** |

That last row is the realistic ceiling for your entire footprint: **~8,400
emails.** At 1,000/month it is **8.4 months of supply**, and then it stops —
because you'd have contacted every qualified trade contractor within service
distance of your homes.

After the harvest, steady state is new-business formation only: roughly one or
two new qualifying contractors per town-trade per *year*, which across the
expanded footprint is a few hundred a month at best, and realistically far
fewer.

**The cheapness and the ceiling are the same fact.** Google costs almost
nothing here precisely because the search space is small. Any version of this
that produced 1,000/month indefinitely would also cost a great deal more,
because it would mean searching geography where you hold no homes.

### What you actually need instead

24,000 homes across 14 markets is ~1,700 homes per market. To quote any job in
any market you need perhaps 5–10 reliable contractors per trade — call it
14 markets × 20 trades × 8 = **~2,240 contractors**.

The harvest delivers that comfortably. Your business requirement is met. It
just isn't expressible as "1,000 emails a month," and a metric that says
otherwise will read as failure in month three while the system is working
exactly as intended.

Better target: **"every market has 5+ contacted contractors in every trade we
service."** That's answerable, actionable, and it's the thing that determines
whether a rep can get three quotes on a house.

---

## 3. Two of your fourteen towns break the state filter

This is the most important thing in your list, and I'd have missed it without
the actual towns.

**Moorhead, MN** is across the river from **Fargo, ND**. It's one metro. The
contractors serving Moorhead are overwhelmingly Fargo businesses with North
Dakota addresses. Your filter (`state = MN`, from `passes_filter` L260) drops
every one of them. Run as-is, Moorhead returns almost nothing and looks like a
dead market.

**Texarkana, TX** literally straddles the Texas–Arkansas line — twin cities,
one economy. `state = TX` discards roughly half the local trade base.

That's **2 of 14 markets, 14% of your footprint**, silently returning garbage.
The state check was written for Loudoun County, where the nearest state line is
far enough away not to matter. Nationally, border markets are common.

**Fix:** `markets` gains an `allowed_states char(2)[]` instead of a single
`state_code`. Moorhead becomes `{MN,ND}`, Texarkana `{TX,AR}`, everywhere else
stays single-valued. Small change, and it converts two dead markets into live
ones. Worth checking the rest of your full list for border towns before the
harvest.

**Key West, FL** is a different problem: an island with no metro ring, so it
can't be expanded, and contractor density is low. Expect it to underperform no
matter what — that's the market, not the tool.

---

## 4. The lever that actually works: more trades, not more towns

You cannot add geography — your geography is fixed by where the houses are.
Adding towns where you hold no homes produces contractors you'll never use.

But you can add **trades in the towns you already have.** Going from 6 to 20
trades is a **3.3× multiplier on the same footprint at essentially no extra
cost** — $34 instead of $0 for the plain 14 towns.

Your six, plus the ones a property consultancy actually calls:

> painter · flooring · pest control · appliance repair · garage door ·
> septic · well & water treatment · tree service · gutters · windows ·
> foundation & waterproofing · mold remediation · cleaning · pool ·
> fence · concrete & driveway · locksmith · chimney

Query templates are per-trade rows in the database, so adding a trade is an
INSERT, not a deploy. This is the single highest-leverage change available to
you, and it costs almost nothing.

---

## 5. Recommended plan

1. **Confirm whether these 14 are your whole list** or one representative row
   per region. The header says "Representative ZIP Code," which suggests the
   latter. It's a 10× difference in everything above.
2. **Add `allowed_states[]`** and set Moorhead to `{MN,ND}`, Texarkana to
   `{TX,AR}`. Audit the full list for other border markets.
3. **Expand each town to its metro ring** — the towns a contractor would
   actually drive to. Roughly 10 per market, fewer for Key West, Laconia,
   Rexburg.
4. **Expand to ~20 trades.**
5. **Run the harvest once.** ~$651, one evening. ~8,400 emails.
6. **Then switch the metric** from volume to coverage, and re-run quarterly to
   pick up new businesses.

Total year one: **~$189 AWS (after credits) + ~$651 Google ≈ $840**, and you
have every qualified trade contractor within reach of 24,000 homes.
