# Build vs buy — 1,000 contractor emails a month

All figures August 2026. Yield assumptions come from your own script's note
at L599: *"roughly half of contractors publish an email, so budget about 2
qualified vendors for every 1 email you want."*

---

## Short answer

Running your own is between **free and about $90 a month**. Buying the same
1,000 records from a list broker is **$210–300 a month**, and roughly half of
those bounce. On unit cost it isn't close.

But the number that matters isn't the monthly cost. It's that **1,000 new
emails a month is not a rate your geography can sustain**, and no amount of
budget changes that. Details below.

---

## 1. What the build actually costs

Google bills every query at Text Search Enterprise (~$0.035) because your
field mask asks for rating, reviews, phone and website. Seven queries per
town-trade. First 1,000 calls each month are free.

| qualified vendors per town-trade | town-trades needed | towns (6 trades) | queries | Google $ |
|---|---|---|---|---|
| 18 (dense metro) | 111 | 18 | 777 | **$0** |
| 12 (typical suburb) | 167 | 28 | 1,169 | **$5.92** |
| 8 | 250 | 42 | 1,750 | **$26.25** |
| 6 | 333 | 56 | 2,331 | **$46.59** |
| 4 (thin rural) | 500 | 83 | 3,500 | **$87.50** |

Add Supabase Pro at $25/month — the free tier technically carries this
workload, but it pauses inactive projects and keeps no backups, and this is
about to become your contractor database.

**Realistic all-in: $25–115/month. Call it $50.** Crawling is free; only
Places queries bill.

**Unit cost: $0.03–$0.12 per verified email.**

---

## 2. The problem with "1,000 a month"

Read the third column of that table again. To produce 1,000 *new* emails you
must search **28–56 towns you have never searched before**. Every month.

Re-running Ashburn next month returns the same plumbers. Google Places is a
directory, not a feed — the qualified population of a town changes by a few
percent a year. So:

- **Year one at that rate: 330–660 distinct towns.**
- Virginia has roughly 100–130 towns worth searching. Maryland adds ~60.
- **You exhaust the DC-to-Richmond corridor in about two months** and spend
  month four sourcing plumbers in Ohio, who cannot service your properties.

The honest shape of this pipeline is not a monthly subscription. It's a
**one-time harvest of your footprint, then a trickle**:

- Month 1: 800–1,500 emails — your entire operating area, all six trades.
- Month 2: 300–500 — the ring beyond it.
- Month 3 onward: 50–150/month of genuinely new businesses.

That is not a failure of the tool. It's what "every qualified contractor
within driving distance of our properties" actually looks like as a number.

### What a full harvest costs

One pass over ~100 searchable towns × 6 trades = 4,200 queries.

- Run in a single month: **$112**
- Spread over four months (~1,050 queries/month): **$0** — it fits the free tier
- Yields roughly **7,200 qualified vendors → ~3,600 published emails**

**Every qualified trade contractor in a state, for about a hundred dollars.**
Buying those same 3,600 records from a list broker is $756–1,080.

---

## 3. The options, honestly

### A. Build it — what we've planned
**$25–115/mo · $0.03–0.12 per email**

You own the data. Filters are exactly yours (4.3+, 25+ reviews, in-state,
directories excluded). Every address is published on the contractor's own
site, so rule 5 holds by construction. Outreach tracking is in the same
system as sourcing.

Costs: five days of build, and it's yours to maintain.

### B. Buy lists — ExactData, DMDatabases, BookYourData
**$0.21–0.30/record → $210–300 per 1,000 · ~$2,500–3,600/yr**

Instant, no build. But: a roofing supplier quoted in the research reported
**half the emails bounced and a third had retired or changed company**. At a
50% bounce rate your effective cost is $0.42–0.60 per usable address — and
bounces are the exact thing your rule 5 exists to prevent. You also have no
control over the quality bar; you cannot ask a broker for "4.3 stars and 25+
reviews." And every competitor buying that list gets the same contractors.

### C. Apollo, ZoomInfo and similar B2B databases
**Apollo $79/user/mo + $0.20/credit overage · ZoomInfo $15,000–31,875/yr, 3-seat minimum**

Wrong tool. These are built for white-collar B2B — org charts, job titles,
corporate domains. A three-person plumbing outfit in Sterling is often simply
not in them. ZoomInfo's median contract is $31,875/year; for sourcing
handymen that is not a serious option.

### D. Google Maps scraping as a service — Outscraper and similar
**~$9–11 per 1,000 with emails and verification**

I have to be straight with you: **the sourcing half of what we're building
can be bought for about ten dollars a month.** Cheaper than running it
yourself. If raw addresses were all you wanted, this would be the answer.

Three reasons it isn't:

1. **It may break your rule 5.** Ask the vendor directly whether addresses are
   scraped from the business's own website or *derived from patterns*. If
   they're pattern-derived — `info@` + domain — that's exactly the practice
   you banned, and no MX check catches it. Get the answer in writing.
2. **Your filters don't survive.** No rating floor, no review floor, no state
   check, no directory blocklist, no named-over-generic ranking. You'd be
   re-implementing the filtering anyway, on someone else's data.
3. **It scrapes Maps rather than using the API**, which sits differently with
   Google's terms than the official Places API you'd be calling.

It gives you a CSV. It does not give you outreach tracking, dedup across
re-runs, or bid history — which is most of what this app is for.

---

## 4. Recommendation

**Build it, but stop treating 1,000/month as the goal.**

The reasoning: at your volume the build is 3–10× cheaper than buying, the
quality bar is enforceable in a way no vendor will match, and the tracker —
which is the part you can't buy at any of these prices — is 80% of the app.
Sourcing is the cheap half.

Concretely:

1. **Run the full harvest of your actual operating footprint in week one.**
   Every town you'd send a contractor to, all six trades. That's your 800–1,500
   emails, and it costs roughly nothing.
2. **Then drop to monthly maintenance** — re-run your core markets to catch new
   businesses, a few hundred queries, comfortably free.
3. **Judge the system on coverage, not volume.** "Do we have 5+ contacted
   contractors per trade in every market we operate in?" is answerable and
   actionable. "Did we get 1,000 emails?" stops being meaningful in month three.
4. **If you genuinely need sustained volume**, that's a decision to expand
   geographically, and the constraint is operational, not technical. The tool
   will keep up; the question is whether a plumber 200 miles away is worth
   emailing.

---

## 5. Where money is actually worth spending

**Your `Contact Name` column is always empty.** L153 hardcodes it to `""`.
What you get is `info@acmeplumbing.com` — a company, not a person.

Cold email to a generic inbox from an unknown real estate business converts
substantially worse than a named owner. If you're going to spend on data,
spend it here: enrich the **200 vendors you actually want to work with** with
an owner's name, at $0.20–0.30 each — **$40–60 total**. That is a far better
use of a data budget than $300/month for a thousand more generic addresses.

That's a v2 feature, and worth more than most of what's in v1.

---

## 6. Two things to check before you scale

**Deliverability.** A young domain sending 1,000 cold emails a month will get
filtered regardless of how valid the MX records are. Rule 5 protects you from
hard bounces; it doesn't protect you from spam folders. Use a separate sending
domain, warm it up, keep daily volume low. Sending is out of scope for v1 —
worth planning before it isn't.

**Google's caching terms.** The Maps Platform terms restrict storing Places
content long-term, with `place_id` explicitly exempt — which is precisely why
the schema keys on `google_place_id`. Storing name, phone and rating
indefinitely in `vendors` is worth a read of the current terms before this
becomes a system of record. I'm flagging it, not advising on it; if it matters
to you, it's a question for your counsel.
