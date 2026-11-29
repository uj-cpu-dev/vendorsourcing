# MiniMax — Design System

One rule underneath all of it: **a one-off style is a bug.** The moment a page
hand-rolls a card because the shared one was "almost right", the system stops
describing the product and starts describing its own history. Anything genuinely
new goes into `web/src/components/kit.tsx`, not inline.

Tokens live in `web/src/index.css` under `@theme`. Tailwind v4 generates every
utility from that block, so changing a token there recolours the entire app.
**There are no hex codes anywhere else in the codebase, and there should not be.**

---

## 1 · Colour

Named by **role**, not by hue. `ink-500` means "secondary text" wherever it
appears. If the grey ever warms up, one line moves. A palette named after
colours drifts the moment two components disagree about which grey means muted.

| Token | Hex | Used for |
|---|---|---|
| `brand-600` | `#0F766E` | Primary. Buttons, active states, spend. |
| `brand-700` | `#115E59` | Primary hover. |
| `brand-50` | `#F0FDFA` | Tinted icon containers. |
| `slate-900` | `#0F172A` | Sidebar background. The only dark surface. |
| `slate-800` | `#1E293B` | Sidebar active fill, hover. |
| `ok-500` | `#10B981` | Ready, positive trend, success. |
| `warn-500` | `#F59E0B` | Warnings, and the "return" series in charts. |
| `bad-500` | `#EF4444` | Errors, negative trend. |
| `ink-50` | `#F8F9FB` | Page background. |
| `ink-100` | `#F3F4F6` | Tracks, skeletons, hairline fills. |
| `ink-200` | `#E5E7EB` | Borders. |
| `ink-300` | `#9CA3AF` | Tertiary text, placeholders. |
| `ink-500` | `#6B7280` | Secondary text, labels. |
| `ink-900` | `#111827` | Primary text. |

### Rules

**Coral is alerts only.** It used to be a second brand colour. A colour that
means "stop" stops meaning it the moment it decorates.

**Amber is used sparingly** — low budget, the return line in the velocity
chart. If amber appears three times on one screen it has stopped being a
signal.

**Colour is never the only carrier.** Status badges pair a dot with a label;
confidence dots carry an `aria-label`; trend chips include an arrow glyph.
Roughly 8% of men cannot separate the teal/green pair we rely on most.

---

## 2 · Typography

Inter. Loaded already; no new webfont.

| Role | Size | Weight | Tracking |
|---|---|---|---|
| Page title | 24px | 600 | −0.02em |
| Page subtitle | 14px | 400 | — |
| KPI numeral | 36px | 700 | −0.03em, tabular |
| Card title | 12px | 600 | 0.05em, uppercase |
| Body | 14px | 400 | line-height 1.5 |
| Label | 12px | 500 | 0.04em, uppercase |
| Micro | 11–12px | 400 | — |

**Every figure uses `.nums`** (`font-variant-numeric: tabular-nums`). Numbers in
this app sit in columns or change in place, and proportional digits make both
jitter.

---

## 3 · Spacing

8px grid. No arbitrary values.

- Page padding: **32px** (`px-8`), 24px on mobile
- Gap between cards: **24px** (`gap-6`)
- Card padding: **24px** (`p-6`)
- Max content width: **1440px**, centred — an ungoverned dashboard on a 34"
  monitor becomes unreadable at the edges
- Left sidebar: **260px**, collapsed **72px**
- Right sidebar: **320px**, drops below the workspace under `xl`

**No card spans multiple grid rows.** A card with `row-span-2` sizes those rows
by half its own height, and the shorter cards beside it stretch with their
content pinned to the top. That is where the gaps came from.

---

## 4 · Elevation

```css
.card {
  background: #fff;
  border: 1px solid var(--color-ink-200);
  border-radius: 16px;
  box-shadow: 0 1px 3px rgba(17,24,39,0.04),
              0 1px 2px rgba(17,24,39,0.02);
}
.card-interactive:hover { transform: translateY(-1px); /* + stronger shadow */ }
```

Two stacked shadows at very low alpha read as *lifted off the page*. One darker
shadow reads as *floating above it*, which on a dense dashboard is noise.

**The sidebar never gets a shadow.** It should read as the edge of the window —
the thing everything else is anchored to — not as a panel hovering over the page.

Radii: **8px** buttons and inputs, **16px** cards, **full** pills. A fourth
radius is a fourth thing to remember and nobody can see the difference.

---

## 5 · Motion

One easing, everywhere: `cubic-bezier(0.4, 0, 0.2, 1)` at **150ms**.
Different curves on different components is what makes an interface feel
assembled rather than designed.

- Buttons: `scale(0.98)` on press
- Cards: 1px lift on hover
- Numbers: count up over 600ms, eased out — **skipped** under
  `prefers-reduced-motion`, and skipped below 10, where counting to 7 is silly
- Everything decorative sits behind Tailwind's `motion-safe:` prefix

---

## 5b · Card tints

Four pastel surfaces, exported from `kit.tsx` as `TINT_CARD` / `TINT_DISC`.
Every tinted thing in the product imports these; nothing hand-rolls "roughly
that green".

| Tint | Surface | Border | Disc |
|---|---|---|---|
| `mint` | `#E9F7EF` | `#D2EDDF` | `#3FBF7F` |
| `amber` | `#FDF6E7` | `#F5E9CE` | `#F5B944` |
| `rose` | `#FDEEE9` | `#F7DDD4` | `#F0714E` |
| `sky` | `#EDF3FD` | `#D9E5F8` | `#4C8DF6` |

`TINT_ORDER` is `mint → amber → rose → sky`. Walk it when a row needs N
distinct tints, so every multi-tile row colours itself the same way round.

**The tint is decorative; `tone` still carries meaning.** A card can be mint
and warn-toned at once — the surface says "this is the second tile", the tone
says "the budget is low". If a colour has to be read to understand the number,
it is a tone, not a tint.

**Four is the cap.** The first draft said three. Sourcing's cost summary is a
four-up row, and forcing four tiles through three tints makes two of them
match, which reads as an accident rather than a decision. A fifth would need
an argument nobody has made.

Where they appear: Overview's three stat cards, the helper card's two queue
tiles, Sourcing's cost summary, Contractors' summary strip. Stage colours are
a *separate* scale — see `STATUS_DOT` / `STATUS_SOFT` in `lib/vocab.ts`,
shared by the board, the status pill and Overview's pipeline strip.

---

## 5d · Table rows

**Every column's primary value sits in one shared 28px band and is centred in
it** (`BAND` in `screens/Vendors.tsx`). Secondary text hangs below.

`align-top` alone is not alignment. It lines up the tops of boxes, and seven
columns at seven font sizes then put their text on seven different baselines —
which is precisely what the contractor table looked wrong for. The eye reads
the writing, not the box.

Two corollaries, both learned the hard way:

- **A fixed column must be wide enough for its longest realistic value.**
  `w-28` on Rating clipped "13,689 reviews" onto a second line, so one row was
  taller than its neighbours. Size to the data, then `whitespace-nowrap`.
- **Don't let a trailing control be `flex-1`'s neighbour.** The email link had
  `flex-1`, so it grew to the column width and pushed the copy button forty
  pixels from the address it copies. `min-w-0 truncate` without `flex-1`.

---

## 5c · Scrolling

**One scroll region: the shell's `<main>`.** `index.css` pins
`html, body, #root` to `height: 100%` and sets `body { overflow: hidden }`;
the shell is `h-full`, not `h-screen`.

This is structural, not stylistic. `100vh` is not the height that is actually
visible once a browser has chrome of its own, so an `h-screen` root gives the
document a few pixels of its own scroll — and the frame then slides under the
toolbar while the content scrolls inside it. Two scrollbars, one of which
moves the whole application.

The consequence: **anything that can outgrow the viewport must own its
overflow.** The login screen does (`h-full overflow-y-auto`). A new full-page
surface that forgets to will be clipped with no way to reach the bottom.

---

## 6 · Components

All in `web/src/components/kit.tsx`.

| Component | Notes |
|---|---|
| `StatCard` | Icon chip, 36px numeral, label, optional progress / sparkline / trend |
| `ChartCard` | Uppercase title, subtitle, actions slot |
| `StatusBadge` | Dot + label + tinted bg. `pulse` for live states **only** |
| `ProgressBar` | Continuous or `segments={10}` for a gauge |
| `Sparkline` | Catmull-Rom smoothing; renders nothing under 3 points |
| `EmptyState` | Icon + headline + instruction + optional CTA |
| `Skeleton`, `StatCardSkeleton` | Shape of what is coming, not a spinner |
| `CountUp` | Animated numeral, reduced-motion aware |

### Two rules the components enforce

**A trend of `null` renders "no comparison", never 0%.** Those are different
claims. Showing 0% for "there is no previous month" is the kind of small lie
that erodes trust in every other number on the page.

**Empty is never a bare zero.** "Nothing yet" is a dead end. "Mark a contractor
as emailed and it shows up here" is an instruction, and costs the same pixels.

---

## 7 · Accessibility, non-negotiable

- Every icon-only control has an `aria-label`
- Every chart carries a visually-hidden `<table>` of the same numbers. An SVG
  of paths is meaningless to a screen reader, and `aria-label="a chart"` is not
  an alternative — it is an admission
- Tooltips open on **focus** as well as hover, wired with `aria-describedby`
- Live regions (`aria-live="polite"`) on: bulk selection count, save
  confirmations, worker status
- Focus rings are never removed — `focus-visible:ring-2 ring-brand-600`
- Body text clears 4.5:1; `ink-500` on white is 5.3:1, `ink-300` is for
  placeholders only and never for content

---

## 8 · Deliberately not adopted

Recorded so the decisions are not silently re-litigated.

| Asked for | Decision | Why |
|---|---|---|
| shadcn/ui + Radix | No | ~120 kB gzipped. We have working equivalents for the six primitives we use. Worth revisiting when we need a combobox or a date range picker, which Radix genuinely does better. |
| Recharts | No | ~95 kB to draw one bar chart and one ring. Hand-rolled SVG cost 1.7 kB and lets the charts say exactly what we want. |
| Framer Motion | No | ~35 kB. CSS transitions cover the lift, the drawer and the count. Revisit for shared-element page transitions. |
| CountUp.js | No | 25 lines in the kit, reduced-motion aware, no dependency. |

Current bundle: **~103 kB gzipped**. The four above would take it past 350 kB.
That is not a rule against dependencies — it is a rule about paying for them
with something.
