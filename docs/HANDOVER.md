# Handover — 30 Aug 2026

State of the project, written to be picked up cold.

---

## 1. Where things stand

**Deployed and working.** Migrations through `030`. A real search has run:
754 contactable contractors, ~18,700 queued, outreach underway in
Jacksonville FL. All 20 countries resolve locations and rank towns by
population.

**Six changes are packaged and NOT yet deployed** (as of 30 Aug midday). In
order:

| Zip | Carries | Needs more than an rsync? |
|---|---|---|
| `fix1` | systemd watchdog (restarts a *hung* worker), migration 031 | **yes** — install the unit file, see below |
| `exec` | Overview restyle: pastel cards, smooth area chart, gradient helper card | no |
| `exec2` | single scroll region, pipeline strip, tint palette shared across screens | no |
| `exec3` | migration 032, mailto percent-decode in the crawler, contractor table alignment | **yes** — migration + worker rebuild |
| `exec4` | Overview layout fix, "At a glance" strip, chart axis fix | no |
| `exec5` | Settings summary cards | no |

### First action next session — deploy all six as ONE deploy

They are cumulative snapshots of changed files, so extracting them in order
produces the final tree. One rsync and one `deploy.sh` is safer than six.

```bash
cd ~/path/to/vendorsourcing
for z in fix1 exec exec2 exec3 exec4 exec5; do
  unzip -o ~/Downloads/vendorsourcing-$z.zip
done
./infra/scripts/verify-tree.sh          # must print "Tree matches the manifest"
```

**The systemd unit is not installed by rsync.** `fix1` changes
`infra/systemd/vendorsourcing-worker.service` to `Type=notify` with a
`WatchdogSec`, and that file has to be copied into `/etc/systemd/system/`
by hand or the watchdog silently does nothing. Ship the unit and the worker
code together — the code calls `sd_notify` and no-ops when `$NOTIFY_SOCKET`
is unset, so unit-without-code would time out at startup.

```bash
export HOST=app.minimaxproperties.com
rsync -av --delete \
  --exclude '.env' --exclude 'node_modules' --exclude 'dist' \
  --exclude 'tsconfig.tsbuildinfo' \
  -e "ssh -4 -i ~/.ssh/vendorsourcing.pem" \
  db infra docs src test web README.md docker-compose.yml \
  package.json package-lock.json tsconfig.json \
  ubuntu@$HOST:/opt/vendorsourcing/

ssh -4 -i ~/.ssh/vendorsourcing.pem ubuntu@$HOST '
  cd /opt/vendorsourcing &&
  sudo cp infra/systemd/vendorsourcing-worker.service /etc/systemd/system/ &&
  ./infra/scripts/deploy.sh'
```

`deploy.sh` does the rest: builds, publishes the UI, applies migrations, runs
the suite, `daemon-reload`s, restarts both units, health-checks, and rolls the
API back if it does not come up.

Deploy is correct when the migration step prints `applying 031_activity.sql`
and `applying 032_percent_encoded_emails.sql`, and the dashboard shows the
pastel cards, the funnel strip and the "At a glance" band.

Then check the watchdog took:

```bash
systemctl show vendorsourcing-worker -p Type -p WatchdogUSec
# want: Type=notify   WatchdogUSec=5min
```

---

## 2. What the sprint changed

The Coverage tab is gone. Adding a market and searching it were two pages for
one decision, split along a line nobody could see: adding coverage is free,
searching costs money, and nothing on screen said so. People added coverage and
waited for contractors that were never going to arrive.

New Search is now the whole job, top to bottom: what trade → where → how
thorough → how many and what it costs → go.

**`start_search()` (migration 027)** does in one transaction what "search
Houston" always meant: resolve Houston, create the towns in its radius, queue
the trades, size the run, reserve exactly that much budget, start the job.
Either all of it happens or none of it does.

**Sizing is server-side and single-sourced.** `estimate_search()` returns
`planned_searches`, and `start_search()` calls the same function to size the
job. These were briefly computed twice — once in SQL to reserve budget, once in
TypeScript to draw the screen — and the only place a disagreement would have
surfaced is the Google bill.

**The cap is applied in searches, not emails.** Your instruction was to size to
exactly N and leave the rest. Stopping mid-town would abandon a town with its
budget partly spent, and a half-searched town is indistinguishable from a
finished one next time you look. So the email target is divided by the measured
yield to get a whole number of searches. The remainder stays as pending
town-trades — visible, unqueued, and unpaid-for. There is a test asserting
`queries_granted == searches × per_town_trade`.

**Countries.** All 20 are loaded and usable — postcodes resolve locations,
populations order the queue. `./infra/scripts/load-country.sh --all` re-runs
everything; see `docs/COUNTRIES.md`.

Population coverage varies by country (Portugal 56%, Canada 24%) and that is
fine: an unmatched postcode sorts last, which is where a hamlet belongs. The
metric that matters is whether the LARGEST towns ranked correctly, which is why
the loader now prints a top-five per country. Spot-check that list against what
you know — it is the only check that has ever caught a problem here.

**Over-free-tier warning.** Exceeding 1,000 queries a month is allowed and does
not require new functionality, per your instruction. It shows an amber panel
naming the free tier, what you've used, how many queries fall outside it, and
the dollar cost — and the button reads `Start sourcing — $12.40`. It does not
block.

---

## 3. Bugs found and fixed this sprint

- **`start_sweep_filtered` had two live overloads.** 020 added an 8th parameter
  with a default and left 018's 7-argument version in place, so every 7-argument
  call failed at *runtime* with `function ... is not unique`. 020 had quietly
  rewritten its own callers rather than dropping the old definition. 027 drops
  it; new calls use named arguments.
- **The estimator ignored its `towns` filter,** so a filtered estimate priced
  every town in the org.
- **Estimate took `trade_key`, sweep took UUIDs.** In the unified form both fire
  from one selection, so `trade_selected(key, id, sel)` now accepts either.
- **`NaN` on the cost card.** A field the API didn't send, multiplied by a
  number. Every figure on that card now passes `Number.isFinite` and unknowns
  render as `—`; the Start button disables itself with "the app and the API are
  out of step" rather than spending money on numbers it can't verify.
- **The postcode loader had never worked.** It used `\copy` with a host path,
  but psql runs inside the db container where that path does not exist. The US
  had data only because an older script loaded it. Every other country had been
  sitting in the dropdown with zero postcodes behind it since Day 1.
- **Four successive join bugs in the population loader,** all with the same
  signature: the script reported success and updated zero rows. A US-only
  admin1 filter; incompatible region schemes between GeoNames' two files
  (`NSW` vs `02`); name transliteration (`Köln` vs `Cologne`); and finally
  GeoNames storing `Munich` — the English name — in the local-name field of
  the record that carries the population. Now keyed on every alternate name,
  matched within 25 miles by coordinates.
- **rsync exit 23 silently disables `--delete`.** A missing source file makes
  rsync print `IO error encountered -- skipping file deletion` and leave stale
  files on the server indefinitely. Written into `docs/RUNBOOK_DAY2.md`.

---

## 4. The delivery problem (read this before shipping anything)

Changes reach the server as a zip extracted over the project, then rsynced.
There is no check that the extract landed where you think. On 27 Aug one zip's
`web/` files landed and its `db/` and `src/` files did not, and every tool in
the chain reported success — rsync said "sent 7849 bytes", deploy.sh said
"Deployed", the migration runner said "schema up to date". All true, all
describing a tree missing half a change.

`infra/scripts/verify-tree.sh` is the missing assertion: sha256 of every
delivered file, checked against `db/MANIFEST`. Run it after extracting and
before rsync.

**This is a patch, not a fix.** The real fix is putting the project under git
and delivering patches — `git apply` fails loudly when applied to the wrong
tree, and it gives you a way back when a deploy goes wrong. Worth doing early
next session; it is about twenty minutes.

---

## 5. Next up

Nothing below blocks the demo. Everything below blocks calling this *handed
over*.

1. **Git.** See §4. About twenty minutes, and it has already cost one full
   debugging session. Six stacked zips is exactly the situation it exists to
   prevent.
2. **The 24,000-property extract.** Still outstanding from the original brief,
   and blocked on the client rather than on code. Needed columns, one row per
   property:

   | column | required | note |
   |---|---|---|
   | `city` | yes | as written |
   | `state` | yes | two-letter code preferred, full name accepted |
   | `zip` | yes | 5-digit; the ZIP alone is enough if city/state are messy |
   | `property_id` | no | anything stable, for de-duplication |
   | `country` | no | assumed US when absent |

   CSV or Excel. Duplicates and blanks are fine — the loader aggregates to a
   count per town. `property_count` is the dominant term in town priority, so
   until this lands the system ranks markets on population alone: it searches
   the biggest towns rather than the ones where you own houses. Single
   highest-value missing input in the project.
3. **A full-size run.** Proven at ~126 queries, one market. The 1,000/month
   mandate has never been exercised end to end, and the measured yield of 2.6
   contacts per search comes from a sample of 16.
4. **Worker death alerting.** `fix1` restarts a *hung* worker, which is the
   half that `Restart=always` could not do. Nothing yet tells a human when it
   dies while nobody is looking — that went unnoticed for a day once already.
5. **Backup restore drill.** `infra/scripts/backup.sh` runs. It has never been
   restored from, so it is not yet a backup.
6. **Docs consolidation.** RUNBOOK_DAY1/DAY2 + this file + README overlap.

**Product backlog** (real work, none of it blocking): ⌘K palette,
notifications, saved searches, mobile card view, Insights tab, team & roles,
CSV import, export PNG, Zapier/Slack. And email integration via Gmail/Outlook
OAuth — worth a design conversation before any code, because it means holding
tokens that can send mail as the user.

---

## 6. Things worth remembering

- **Migrations are never re-run.** A fix to an applied migration goes in a later
  file. This has caught us twice.
- **`SECURITY DEFINER` bypasses RLS.** State scoping must be restated explicitly
  inside definer functions; a test caught a rep updating out-of-scope vendors.
- **Never guess email addresses.** Only addresses published on the vendor's own
  site are recorded. Generating `info@domain.com` and mailing it produces hard
  bounces that damage the sending domain. Hard rule.
- **A loader that reports success and changes nothing is the default failure
  mode here.** Four bugs in one afternoon, every one of them invisible in the
  exit code and obvious in one row of output. Look at the data before forming a
  theory about it.
- **The measured yield is 2.6 contacts per search,** from 16 searches. My
  original UI estimate was ~45% optimistic. Trust `measured_yield`, not
  intuition, and re-check it as the sample grows.
- **Two credentials were pasted in chat during this project** — a Google API key
  and the admin password — and both were rotated. Worth a habit of pasting
  redacted output.
