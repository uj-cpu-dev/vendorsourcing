# Frontend I — Coverage, New Search, Job Progress

Three screens plus login, in `web/`. React 19 + TypeScript + Vite + Tailwind 4,
built to static files and served by the Caddy that is already running. No
second server, no extra systemd unit, no Node process rendering HTML.

**9 frontend tests pass** (the SSE parser), on top of the backend's 156.

---

## Where it runs

`deploy.sh` now builds `web/` and publishes it to `/srv/app`, which the
Day 1 Caddyfile already pointed at. The whole frontend is three files on disk
and costs nothing to run.

The deploy verifies the UI separately from the API, because "API works, browser
shows 404" is a real state we have already been in once — Caddy can proxy
`/api` perfectly while `/srv/app` is empty.

Assets are fingerprinted and cached for a year; `index.html` is explicitly
`no-cache`, or a deploy would leave everyone on the old bundle until they
hard-refreshed.

---

## Decisions worth knowing about

### The access token never touches localStorage

It lives in a module variable. The refresh token is in localStorage because it
has to survive a reload, and it **rotates on every use** — the server revokes
the old one — so a stolen refresh token is single-use and detectable.

Refreshes are de-duplicated. Without that, a screen firing four requests on
mount sends four refresh calls; rotation means three of them present an
already-used token and revoke the session that was just renewed. That bug looks
like "it randomly logs me out."

### The progress stream uses fetch, not EventSource

`EventSource` cannot set an `Authorization` header. The usual workaround puts
the token in the query string, which writes it into Caddy's access log, the
browser history, and any proxy in between. A bearer token in a URL is a bearer
token you have published.

So the stream is `fetch` + a `ReadableStream` reader, which costs about twenty
lines of wire-format parsing. That parser is the one piece of frontend logic
with its own test suite, including a case that feeds it **one byte at a time**,
because TCP does not respect message boundaries and a frame split mid-JSON is
what makes a progress bar freeze at 40% in production and work perfectly on
localhost.

### Nothing spends money without showing the price first

- **Coverage** has two buttons. *Estimate* is read-only and prices the paste;
  only *Add coverage* writes. That separation is why a national rollout can be
  driven by someone pasting ZIP codes.
- **New Search** prices every control live. Move the "result pages" slider to 2
  and the warning says every page is a separate billed call. The summary shows
  what will actually run — bounded by remaining budget, not by what you typed —
  and what it would cost at Google's rates if you were paying.

### Unresolved lines are shown, never swallowed

Paste 200 towns with three typos and the screen names the three. A silent drop
here means a market you think is covered and isn't, discovered a month later.

---

## What each screen does

**Coverage** — paste ZIPs or `City, ST`, pick a radius, estimate, commit. Below
that, live rollups by state and by town. Towns whose ring crosses a state line
show a `MN+ND` badge, so the border-market handling is visible rather than
something you have to trust.

**New search** — four counters across the top (queries left, contractors
reachable, queue depth, sites to crawl), then the sliders and a live cost
summary. Starting a search hands off to the worker and jumps to the progress
screen.

**Searches** — the last 20 jobs, and a live panel for any one of them: a
progress bar, four counters, and towns appearing as they finish with the number
of qualified vendors each produced. Admins can cancel, which now refunds
unspent budget (migration 015).

---

## Not here yet — Frontend II

The vendor table, CSV download button, threshold editor and dashboard. The API
for all of it is already deployed and tested; these are screens, not new
capability.

---

## Running it locally

```bash
cd web
npm install
npm run dev
```

`npm run dev` proxies `/api` to the deployed box, so there is no second copy of
the backend to keep in sync while working on screens. Point it elsewhere with
`VITE_API=http://localhost:8080 npm run dev`.
