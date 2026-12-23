# Progress: WorthIt

> What works, what is outstanding, and why. Change history is in git; recent changes are in
> `activeContext.md`.

## What Works (all deployed — frontend `v=45`)

**Search & analysis**
- ✅ Search by town, any postal code (HDB: 500m; condo: its own page; other buildings: 800m), street (300m), MRT station
  (800m), district (D01–D28), private project, or BTO project; autocomplete with type badges.
- ✅ Area overview: median, $psf, price range, per-flat-type cards, percentiles (p10–p90),
  multi-select room groups (2 / 3 / 4 / 5+ RM).
- ✅ Dual-line $/sqft trend chart (HDB + private) with 6m/1y/3y/5y trend % (3-month rolling avg).
- ✅ Price distribution histogram; filterable/sortable transactions (table on desktop, cards on mobile).
- ✅ Map: deal-score coloured markers (HDB + private), MRT overlay, lease in popups, every block in
  the radius gets a marker, nearby private projects within 800m, nearest-MRT distance + walk time
  in every popup and mobile card.
- ✅ Town comparison: `/compare/<a>-vs-<b>[-vs-<c>][/<flat-type>]` — 2–3 towns side by side
  (median, $psf, 1y change, volume, most popular type) with one trend line per town.
- ✅ Check My Price: `/api/valuation` Deal Score + fair-value range from storey-adjusted nearby comps;
  entry via postal results card, 💰 buttons on transaction rows, `/check/<postal>?price=` links.
- ✅ Private projects: project overview, district context, EC / MOP detection.

**BTO**
- ✅ 121 launches / 474 projects (Apr 2001 → Nov 2026, all official) from `scripts/bto_launches.json`;
  `/bto` index + `/bto/<slug>` pages with flats, prices, BTO-vs-nearby-resale comparison.
- ✅ Post-MOP projects show their own resale transactions (`scripts/bto_project_blocks.json`, 219/262
  projects; MOP gate = remaining lease < 95y); studio-only projects show a 30-year-lease note.

**SEO**
- ✅ Edge-side rendering for bots (incl. AI crawlers) with data-driven titles, JSON-LD, page content.
- ✅ Programmatic pages: towns, town × flat-type, districts, private projects, BTO projects, 48
  adjacent-town comparisons; 881-URL sitemap.
- ✅ E-E-A-T pages `/about`, `/methodology`, `/data-sources`; soft-404 guard; freshness notes.
- ✅ Same-origin `/api/*` proxy so Googlebot can render pages.
- ✅ IndexNow ping on every frontend deploy; Cloudflare Crawler Hints on.

**Platform**
- ✅ Cloudflare Pages frontend + Fly.io API + SQLite on a Fly volume; ~US$2–3/month (always-on Fly machine).
- ✅ Daily automated data refresh (GitHub Actions → build → gzip → SFTP → atomic swap → restart).
- ✅ Light/dark theme; mobile UX (jump bar, FAB, share, card tap → map highlight).
- ✅ In-app feedback → separate `feedback.db`; GA4 with SPA page views + custom events.
- ✅ 454 unit + integration tests + 145 pytest tests (data scripts) + 19 smoke tests; every deploy
  gated on `npm test`.
- ✅ Nightly refresh fails loudly on partial downloads and refuses to deploy a short DB.

## Outstanding

### Engineering
- 🔲 Split the monolithic `server/index.js` (~3,750 lines) into modules.
- 🔲 Small speed-ups: cache the town list and `/api/status` counts; `(block, street_name)` index for
  `/api/valuation`; JSON 404 for unknown `/api/*` paths (currently fall through to `index.html`).
- ⏭️ Deferred by choice: replace the Tailwind Play CDN with prebuilt static CSS (biggest Core Web
  Vitals win, higher regression risk).

### Search indexing & distribution
- 🔲 GSC indexing requests, Bing submissions and status: `activeContext.md` § Current Focus.
- 🔲 Backlinks — see playbook below.

## Feature Ideas (proposed 2026-11-13, ranked by usefulness to buyers and owners; S = under a day, M = a few days)

Suggested order: 1 and 2 together (same card, same endpoint), then 3, then the rest. Fix the repeated landed sales
(`FEATURES.md` Appendix B) before 4 and 5: they skew private averages.

1. **"What's my flat worth?"** (S–M) — a fair-value range without an asking price, for sellers and owners. `/api/valuation` returns
   early when `price` is missing; move that below the fair-value maths and return the range with a null score. The price box
   becomes an optional second step. Keep the "indicative estimate" line; every card load then runs the comps query.
2. **Full sale history for one block** (S–M) — `/api/valuation` already loads it as `blockTxs` and discards it: return it, list it in
   the same card, add a yearly median line per flat type (`renderTrendChart({ canvasId, series })`). Cap at 500 rows if size matters.
3. **Budget finder** (S–M) — "where can I buy a 4-room for $600k?" New `/api/budget?max=&flat_type=&min_lease=`: 12-month sales by
   town, with median, count and share within budget; rows link to `/hdb/<town>/<flat-type>`. Default minimum lease 60+ years,
   or very old flats look like bargains. No `/budget` URL at first.
4. **New sale / sub-sale / resale on private pages** (S–M) — partly built: district, station and street cards split new sales from
   resales. Left: a badge and filter on private rows, and the split on project pages. Leave the headline medians mixed.
5. **Upgrade / downgrade gap in a town** (M) — "I own a 4-room": the price gap to every other flat size, EC and condo. Uses data the
   town page already fetches (`prices_by_type` from area-overview and district-summary). Only when no flat type is selected. Say
   that it shows price gaps, not cash needed, and that condo figures cover a whole district.
6. **"My places"** (S–M) — save a block or town in `localStorage`; the home page shows new sales since the last visit. Up to 5.
   Sales are dated by month, so "new" means newly published; a 12-month count can fall, so never show a negative number. Lost
   if browser data is cleared.
7. **Primary schools within 1 km** (M) — a yearly script (MOE list from data.gov.sg, geocoded with OneMap) writes a JSON file; a
   helper beside `MrtNearest` adds it to popups and the block card. MOE measures from the school boundary: label it approximate
   and link to OneMap's School Query. Dataset format not checked.
8. **HDB rents and gross yield** (M) — data.gov.sg "Renting Out of Flats" (existence not confirmed) → median rent per town × flat type,
   yield = rent × 12 ÷ median price. A failed rental download must not block the nightly refresh. No floor area or storey in
   the data, so town level only.

**Left out on purpose**: million-dollar flat tracker and monthly reports (mainly traffic plays); Check My Price for private property
(URA gives only a floor range, so the fair range is wide); email alerts (need a writable store and unsubscribe handling; idea 6
covers most of it); stamp duty / grant / loan calculator (rules change and a wrong figure does real harm).

## Backlink Playbook

Google won't index a new subdomain nothing links to, so off-site links are the biggest remaining
lever. Link to the most relevant deep page (e.g. `/hdb/tampines/4-room`), never just the homepage.

1. **Citations (do first)**
   - 🔲 **data.gov.sg app showcase** — WorthIt is built on their HDB resale dataset; a `.gov.sg` link.
   - Product Hunt (Tue/Wed launch), BetaList, SaaSHub, AlternativeTo (as a free alternative to
     PropertyGuru / 99.co / SRX).
   - GitHub README, LinkedIn, any personal site.
2. **Community** — r/singaporefi, r/askSingapore, HardwareZone EDMW / Money Mind, Seedly community,
   SG property Telegram groups: genuinely helpful answers linking a specific town or BTO page.
3. **Content / PR** — pitch a data snapshot (e.g. "cheapest towns by Deal Score", BTO launch price vs
   today's resale) to Seedly, Dollars and Sense, MoneySmart, Stacked Homes; answer journalist
   requests with a stat + link.

Avoid paid link farms and mass-posting the same link (penalty / spam risk).

## Known Issues
- Google has indexed 0 pages (`activeContext.md` § Current Focus). Open bugs: `FEATURES.md` Appendix B.
