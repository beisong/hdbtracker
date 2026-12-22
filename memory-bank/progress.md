# Progress: WorthIt

> What works, what is outstanding, and why. Change history is in git; recent changes are in
> `activeContext.md`.

## What Works (all deployed — frontend `v=39`)

**Search & analysis**
- ✅ Search by town, postal code (500m true-radius via `hdb_block_coords`), district (D01–D28),
  private project, or BTO project; autocomplete with type badges.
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
  adjacent-town comparisons; 904-URL sitemap.
- ✅ E-E-A-T pages `/about`, `/methodology`, `/data-sources`; soft-404 guard; freshness notes.
- ✅ Same-origin `/api/*` proxy so Googlebot can render pages (fixed 2026-09-26).
- ✅ IndexNow ping on every frontend deploy; Cloudflare Crawler Hints on.

**Platform**
- ✅ Cloudflare Pages frontend + Fly.io API + SQLite on a Fly volume; ~US$2–3/month (always-on Fly machine).
- ✅ Daily automated data refresh (GitHub Actions → build → gzip → SFTP → atomic swap → restart).
- ✅ Light/dark theme; mobile UX (jump bar, FAB, share, card tap → map highlight).
- ✅ In-app feedback → separate `feedback.db`; GA4 with SPA page views + custom events.
- ✅ 386 unit + integration tests + 141 pytest tests (data scripts) + 19 smoke tests; every deploy
  gated on `npm test`.
- ✅ Nightly refresh fails loudly on partial downloads and refuses to deploy a short DB.

## Outstanding

### Features
- 🔲 **MRT search, phase B (~1–2 days)**: MRT branch in `/api/resolve` after exact-town match
  (bare "bishan" → town; "bishan mrt" / "bishan station" / "NS17" → station), autocomplete entries
  with an MRT badge, then reuse the postal pipeline (`/api/area-overview?lat=&lng=`) with an optional
  `radius` param (800m for MRT, capped ≤1000m). Route `/mrt/<station-slug>` + SEO branch + ~180
  sitemap entries.
  - **Gotcha**: `public/data/mrt_stations.json` is frontend-only and `.dockerignore` excludes
    `public/`, so the API can't read it — keep a canonical copy at `server/data/mrt_stations.json`
    with a sync-check test.

### Engineering
- 🔲 Split the monolithic `server/index.js` (~3,600 lines) into modules.
- 🔲 Audit leftovers: cache the town list and `/api/status` counts; `(block, street_name)` index for
  `/api/valuation`; JSON 404 for unknown `/api/*` paths (currently fall through to `index.html`).
- ⏭️ Deferred by choice: replace the Tailwind Play CDN with prebuilt static CSS (biggest Core Web
  Vitals win, higher regression risk).

### Search indexing & distribution
- 🔲 GSC indexing requests, Bing submissions and status: `activeContext.md` § Current Focus.
- 🔲 Backlinks — see playbook below.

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
- Google has indexed 0 pages; open bugs are listed in `activeContext.md` § Current Focus.

## Evolution of Project Decisions
- Started HDB-only; added URA private property, then BTO launches, then post-MOP BTO resale.
- Nearby-block lookup: street names → Nominatim 9-point reverse geocoding → `hdb_block_coords`
  distance query (no external API).
- DB build: SSH + Python on Fly OOM'd → local/CI build + gzip SFTP upload with atomic swap.
- SEO: on-page work first (May–Jun 2026); GSC data in Sep showed the real blocker is indexing and
  backlinks, not on-page content.
- BTO project → block mapping: OneMap `BUILDING` names, not geometric heuristics.
