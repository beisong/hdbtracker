# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# System Instructions

Project status, history and background live in `memory-bank/`. Do not deploy unless I asked you to do so.

### Memory bank
Read the files the task needs:
- `memory-bank/activeContext.md`, "Current Focus & Next Steps" section only: read before changing code
- `memory-bank/progress.md`: what works, what is outstanding, feature ideas, backlink playbook
- `memory-bank/systemPatterns.md`, `memory-bank/techContext.md`: architecture and tech stack
- `memory-bank/productContext.md`: scope, goals and users

`FEATURES.md` maps each feature to its code; its Appendix B is the only list of open bugs. Read only the section you need.

### Maintenance Directive
When a task is completed, or when the user asks you to update the status, you are responsible for updating `activeContext.md` and `progress.md` to reflect the current state of the workspace, what was changed, and what next steps remain. Keep both short: one or two lines per change, and delete finished items instead of marking them done. Do not alter architecture or tech stack notes unless structural changes were deliberately made.

### Cloud / PR sessions (claude.ai/code)
These override the Maintenance Directive above when you are working on a branch for a PR:
- Never deploy (no Fly/Cloudflare credentials here anyway).
- Do NOT edit `memory-bank/*`, the test counts in CLAUDE.md, or the `?v=N` cache-bust numbers —
  the owner updates these after merging, to avoid conflicts between parallel PRs.
- `npm test` must pass before you finish. For Python changes also run
  `python -m py_compile scripts/<file>.py`.
- `server/db/resale.db` is not in the repo; tests use the fixture DB in `tests/fixtures/`. Don't try
  to download real data or call OneMap/data.gov.sg/URA.
- If you add fixture rows to `tests/fixtures/seed.js`, update the count in `tests/integration/status.test.js`.
- Keep changes scoped to the task; list assumptions in the PR description.

## Commands

```bash
npm start              # Run server (http://localhost:3000)
npm run dev            # Run with --watch (auto-restart on changes)
npm run download-hdb   # Download HDB transactions from data.gov.sg into resale.db
npm run download-ura   # Download URA private property data (requires URA_API_ACCESS_KEY in .env)
npm run download       # Both (download-hdb recreates the DB, so URA must always follow it)
npm run deploy:data    # Upload local resale.db to Fly (WAL checkpoint, gzip, atomic swap, restart)
npm run deploy         # Deploy API to Fly.io + frontend to Cloudflare Pages
npm run deploy:api     # Deploy API only (npm test && fly deploy)
npm run deploy:frontend # Deploy frontend only (npm test, bump ?v=N, wrangler via scripts/deploy-frontend.js, live-file check, IndexNow ping)
```

```bash
npm test                # Run unit + integration tests (598 tests, Vitest + supertest)
python3 -m pytest tests/python -q  # Python data-script tests (157; needs pip install pytest pyproj)
npm run test:smoke      # Smoke tests against live worthit-api.fly.dev (19 tests)
npm run test:smoke-local # Smoke tests against localhost:3000
```

To update data on production, run `npm run download`, then `npm run deploy:data`. Never upload a DB built by
`download-hdb` alone: it recreates the file without URA rows, so production would lose all private-property data.

## Architecture

Split deployment: static frontend on **Cloudflare Pages**, REST API on **Fly.io**.

```
Cloudflare Pages (public/)          Fly.io (server/)
┌──────────────────────────┐        ┌─────────────────────────────┐
│ functions/[[path]].js    │──bot──▶│ /api/seo/metadata           │
│ (Edge Function)          │        │ /api/seo/sitemap             │
│                          │        │                              │
│ index.html (SPA)         │─/api/*▶│ Express + better-sqlite3    │
│ js/app.js                │        │ server/db/resale.db (volume) │
│ js/api.js                │        └─────────────────────────────┘
│ js/charts.js             │
│ js/map.js                │
└──────────────────────────┘
```

**`public/config.js`** sets `API_BASE = ''` — the SPA always calls same-origin `/api/*`. Locally Express serves it; in production `functions/[[path]].js` (`proxyApi()`) proxies `/api/*` to `https://worthit-api.fly.dev`. This is deliberate: Googlebot's renderer failed to fetch from the separate Fly host ("Failed to fetch" full-screen error in GSC Live Test), so don't point the browser back at Fly directly. The proxy overwrites `X-Forwarded-For` with `CF-Connecting-IP` (feedback rate limiter keys on it) and strips upstream `Content-Encoding`/`Content-Length` so Cloudflare negotiates compression per client.

## Database

Single SQLite file (`server/db/resale.db`), opened read-only in WAL mode. One `transactions` table holds both HDB and private property records, distinguished by `dataset_source` column (`'URA_PRIVATE'` vs HDB records). A `project_coords` table stores lat/lng for private property projects.

The DB is never bundled in Docker — it lives on a Fly.io persistent volume at `/data/resale.db`. Run `npm run download` locally to generate it.

## Key Patterns

**Street name matching** uses a 4-strategy cascade (server/index.js `findDbStreets()`):
1. Exact match
2. Compressed form (STREET→ST, BUKIT→BT via `compressStreetName()`)
3. Expanded form (ST→STREET, BT→BUKIT via `expandStreetName()`)
4. Keyword fallback — strip road-type stop words, LIKE-query meaningful words

**Map marker coords**: `/api/area-overview` attaches `lat`/`lng` to every transaction it returns (from `hdb_block_coords`), so `map.js` places HDB markers without geocoding; there is no geocoding endpoint, and transactions without `lat`/`lng` are simply not plotted. Block-filtered searches (postal/street) return the latest **3 transactions per block** (window function, cap 400) so every block in the radius gets a marker; town searches keep newest-200. `project_coords` is keyed by **(project, street_name)** — URA files every unnamed landed sale as `LANDED HOUSING DEVELOPMENT` (and some flats as `RESIDENTIAL APARTMENTS`) across hundreds of streets, so a project-only key pinned them all on one street; the frontend `App.privateAddress()` shows only the street for these generic names and joins coords via `App.coordKey(project, street)`. The server's `GENERIC_PRIVATE_PROJECTS` / `NOT_GENERIC_PROJECT` keeps these names out of every project list (top projects, autocomplete, slug resolution, sitemap, bot district pages) while their sales still count in area stats — the list is duplicated in `download_ura_data.py` and `app.js`, keep all three in sync. Private `remaining_lease_years` is measured **at the sale** (`parse_tenure(tenure, sale_year)`), matching data.gov.sg's HDB value — never against a fixed or current year. Private markers come from `/api/nearby-hdb` `nearby_projects` (true 800m haversine radius, ≤40 projects, `dist_m` attached) and are added only after `TransactionMap.load()` resolves — `addNearbyProjects()` no-ops if the map isn't initialized.

**SEO for bots** (`functions/[[path]].js`): Cloudflare edge function detects crawlers via User-Agent regex, fetches metadata from Fly.io (`/api/seo/metadata`), and injects `<title>`, `<meta>`, OpenGraph, and JSON-LD into the HTML before serving. Normal users get the SPA directly. The SPA sets its own `<title>`/description from the same endpoint (`/api/seo/metadata?route=`, in `_applySeoMetadata()`; with `head=1`, which leaves out the bot-only page content) so JS-rendering crawlers see the same title as non-rendering ones — edit titles only in the server's metadata branches. Private project slugs resolve exactly first (`slugToProject()` slug map), fuzzy LIKE only as a fallback; BTO slugs likewise via `slugToBtoProject()` (`/api/bto/project-overview?slug=`, used by the `/bto/<slug>` route and BTO autocomplete before falling back to `search()`). If the API returns 503 or an empty URL list, the edge sitemap returns 503 rather than an empty sitemap. Metadata is memoized per route in the **edge Cache API** (24h, `waitUntil`, complete payloads only) because the API can be cold after a deploy or restart; on a cold miss the edge waits 8s, then returns `503` + `Retry-After: 300` to crawlers (link-preview bots get the page with the static title instead).

**Crawl control** (`functions/[[path]].js` + `server/index.js`): the edge serves a real **404** for any extension-less path that isn't a known SPA route shape (`SPA_ROUTE_PATTERNS`; deep routes that fail to resolve stay 200 + server `noindex`), so junk URLs like `/foo/bar/baz` or `/_headers` can't burn crawl budget. All `/api/*` responses carry `X-Robots-Tag: noindex, nofollow` (set in the edge `proxyApi()` and a matching Express middleware) — a header, not a robots `Disallow`, so Googlebot's renderer can still fetch `/api/*` (the same-origin render fix). `robots.txt` (kept in sync between `public/robots.txt` and the edge generator) also `Disallow: /_headers`.

**IndexNow** (`scripts/indexnow-ping.js`, chained onto `deploy` / `deploy:frontend`): after each frontend deploy, every sitemap URL is submitted to IndexNow (Bing, Yandex, DuckDuckGo, Naver, Seznam). **`public/a464a4c238872496dcaa8d33718f8e13.txt` must never be deleted** — IndexNow re-validates that key file on every submission and returns `403 SiteVerificationNotCompleted` without it. The script is deliberately non-fatal (logs a warning, exits 0) so a search-engine outage can't block a deploy. Cloudflare's own Crawler Hints toggle (Caching → Configuration) pings IndexNow independently with a separate Cloudflare-managed key; the two don't conflict.

**URL routing**: `history.pushState()` SPA navigation with routes `/hdb/<town-slug>`, `/hdb/<town-slug>/<flat-type>`, `/postal/<code>`, `/district/<code>`, `/private/<project-slug>`, `/bto`, `/bto/<project-slug>`, `/check/<postal>?price=`, `/mrt/<station-slug>`, `/street/<street-slug>`, `/compare/<a>-vs-<b>[-vs-<c>][/<flat-type>]`. `popstate` listener handles back/forward. Anything that opens a page must run inside `App._navigate()` and pass its requests through `latest()`, so an older, slower answer can't replace a newer page. When it opens nothing it returns `false`, which reopens the page it interrupted (`/` and `/check` return nothing on purpose: they cancel it), and it ends by calling another navigating method only through `latest.handOver()`. GA4 `page_view` events fire on each route change.

**Units**: DB stores sqm/psm. All display values are converted to sqft/psf via `sqmToSqft()` / `psmToPsf()` helpers in `app.js` (factor: 1 sqm = 10.7639 sqft). DB schema and server SQL are unchanged.

**Flat type selection**: five buttons — All, 2 RM, 3 RM, 4 RM, 5 RM+ — multi-select (empty Set = All). Each button is a *group* of real flat types (`ROOM_GROUPS` in `app.js`, `FLAT_GROUPS` in `server/index.js` — keep in sync): 2 RM = 1-room + 2-room, 5 RM+ = 5-room + Executive + 3Gen (`MULTI-GENERATION`). `selectedFlatTypes` holds group keys; `_getFlatTypeParam()` expands them to the comma-separated real types the server's `flat_type` param takes (`addFlatClause()` builds `= ?` or `IN (?,?)`). The same groups drive `/hdb/<town>/<2-5>-room` pages (title "5 Room+"; `/executive` pages were retired — the edge returns 404 for `/hdb/<town>/executive` and `/compare/…/executive`, and the sitemap omits them), compare pages, BTO pages (`_renderBtoFiltered()`: flat cards, vs-resale table, post-MOP resales, nearby HDB markers; Studio = 2 RM, unsplit "4-Room / 5-Room" rows show under both) and the transaction list (`applyTransactionFilters()`; private rows are grouped by floor area — <65 / 65–85 / 85–110 / 110+ sqm, landed always 5 RM+ — matching `estimateBedrooms()`). HDB and BTO price cards follow the selected flat types; private price cards and summaries/medians are unfiltered by design. Private price cards are one per property type × size group (`PRIVATE_SIZE_GROUP` SQL in `server/index.js`, same cut-offs → `size_group`), because one average over a mixed project (e.g. 40–160 sqm) gave a misleading single "~2-bed" label.

**Valuation / Check My Price** (`GET /api/valuation`): subject block by `postal` or `block`+`street` (from `hdb_block_coords`). Without `price` returns `block_facts` (flat types, standard areas, storey ranges, remaining lease — all inferred from the block's transaction history; lease = newest tx's `remaining_lease_years` minus elapsed time, NOT `lease_commence_date` which the test fixture lacks). With `price`: comps ladder 500m → 1000m → drop lease band → town fallback (12-month window, lease ±10y, `MIN_COMPS=8`); comps storey-adjusted via lease-banded town×type buckets (`computeStoreyFactor`, clamped ±10%); `deal_score = clamp(50 − 250×deviation, 0, 100)` (≥70 Good deal / 45–69 Fair / <45 Premium). Frontend: `#valuation-section` card (`index.html`), shown after postal searches and by clicking the price on an HDB transaction row (mobile cards: a 💰 button); deep link `/check/<postal>?price=` (noindex, canonical → `/check`).

**findNearbyHdbBlocks** is true-radius: SQL bounding box is only the index prefilter; exact haversine decides inclusion, and each row carries `dist_m`, sorted nearest first.

**BTO Launches**: `scripts/bto_launches.json` (hand-curated per launch from HDB's official Annex A press-release PDF — never scrape `homes.hdb.gov.sg`, it's bot-blocked) seeds a `bto_projects` table, dual-seeded like `hdb_block_coords` (Python `seed_bto_projects()` in `download_data.py` drops+recreates on every rebuild since the JSON is sole source of truth; server-side `seedBtoProjects()` fallback on startup, but only when the table is missing — a plain code deploy does *not* refresh BTO data, only the full nightly data-rebuild workflow does). One row per project × flat-type variant; an upcoming/unpriced project gets one placeholder row (`bto_label=''`) so it still appears in listings. Never inserted into `transactions`. `GET /api/bto/launches` (grouped listing), `GET /api/bto/projects` (autocomplete, mirrors `/api/private/projects`), `GET /api/bto/project-overview` (flats + a standalone comps ladder — 1000m → 2000m → town, `MIN_COMPS=5` — reusing `findNearbyHdbBlocks`/`median`/`percentile`, NOT `/api/valuation`'s internals; gracefully falls through to the town-level basis when a project's `lat`/`lng` is null). `/api/resolve` does an **exact-match-only** BTO check (a name shared by two launches also matches without its suffix and opens the newest; no LIKE fallback — BTO names often contain town names, e.g. "SEMBAWANG PORTICO", so partial matching there would risk shadowing the town). Frontend: `renderBtoResults()`/`renderBtoIndex()` in `app.js`, routes `/bto` + `/bto/<slug>`, `map.js` `loadBtoSite()` draws an orange pin via `render([], resolvedData)` (a project with null `lat`/`lng` — see below — simply renders with no pin, guarded by existing `resolvedData.lat && resolvedData.lng` checks). **`bto_launches_info/`** (repo root) archives every launch's source PDFs (`<launch_id>-annex-<letter>-<desc>.pdf` or `<launch_id>-brochure-<project>.pdf`) plus one human-readable `<launch_id>-<project-slug>.md` reference summary per project — see the `seed-bto-launch` skill for the full curation runbook, including the `housingmap.sg/bto/` fallback used when a launch's official Annex A is unrecoverable, and (for pre-2010 launches) HDB's legacy VSF microsite archive (`www.hdb.gov.sg`/`www69`/`www101.hdb.gov.sg/hdbvsf/...`, captured in Wayback back to 2001) which often has richer plain-text price tables than either the official Annex A or housingmap.sg's brochures.

**BTO project resale (post-MOP)**: `scripts/bto_project_blocks.json` maps each BTO project to its real HDB blocks, generated by `python scripts/fetch_bto_blocks.py` from OneMap search's `BUILDING` field (HDB precinct name, e.g. every Punggol Regalia block has `BUILDING = "PUNGGOL REGALIA"`) — don't use radius/lease-year guessing, it mis-assigns blocks in dense BTO estates. The script is incremental (skips projects already in the file; `--refresh` / `--project NAME` to re-query), only queries projects plausibly past MOP (launch + `waiting_months` (default 48) + 60 months), newest first, and throttles OneMap (1.5s gap, backoff on empty/non-JSON responses — OneMap silently rate-limits). It splits combined names (`A & B`, `X I & II`, `A, B & C @ Town`), strips `(PHASE N)`/`(MON YYYY)` suffixes, retries `ST`→`SAINT`, resolves postal → `hdb_block_coords` for the transactions street spelling, and drops blocks whose lease year falls outside launch+1..+8 (precinct names reused by 1970s–90s blocks at upgrading; shared names like SEGAR MEADOWS across two exercises are split by closest launch year) into a `dropped` list for review. Entries with `"source": "manual"` are hand-curated for OneMap misses and never overwritten. The server loads it in-memory (`BTO_PROJECT_BLOCKS`, env `BTO_BLOCKS_PATH` overrides — tests use `tests/fixtures/bto_project_blocks.json`), so an **API deploy** ships changes, no DB rebuild. `btoProjectResale()` adds `project_resale` to `/api/bto/project-overview` — the project's own resales (≤200 newest), per-flat-type 12-month median vs launch-price midpoint — but only counts transactions with **remaining lease < 95 years** (MOP gate; `BTO_MOP_REMAINING_LEASE`); null otherwise. Frontend `renderBtoProjectResale()` fills `#bto-resale-container`; the bot SEO page for a post-MOP project switches its title to "<Project> Resale Prices" and adds a resale FAQ + latest-10 table. Re-run the fetch script periodically to pick up projects as they reach MOP.

**Town comparison** (`/compare/<a>-vs-<b>[-vs-<c>][/<flat-type>]`, 2–3 towns; flat type `2-room`…`5-room`): `App` compare methods in `app.js` (`#compare-section`, "+ Compare" select `#compare-add-select` on HDB results) fetch `/api/area-overview` per town in parallel — no dedicated endpoint. URL is canonicalised to alphabetical order with `replaceState`. `charts.js` `renderTrendChart()` also accepts `{ canvasId, series: [...] }`. SEO: `/compare/` branch in `/api/seo/metadata` (invalid/duplicate towns → noindex) and ~50 adjacent-town pairs in the sitemap (3 nearest by block centroid + same-district pairs); `/compare/` is in the edge `SPA_ROUTE_PATTERNS`.

**Nearest MRT** (`MrtNearest` in `map.js`): one shared fetch of `/data/mrt_stations.json` (also used by the MRT overlay), haversine nearest station, label "🚇 450m to Bishan (NS17) · ~6 min walk" (80 m/min). Added to every map popup via a `popupopen` hook and to mobile cards when the transaction has `lat`/`lng`.

**MRT station search** (`/mrt/<station-slug>`, noindex, not in the sitemap): "Tampines MRT" (typed or picked from autocomplete) shows HDB + private sales within a fixed 800m straight line; a bare name still opens the town/project, station codes are not searchable, LRT-only stops are left out (`MrtNearest.mrtStations()`). The browser sends the station's coordinates, so the API never needs the station file. `/api/area-overview?lat=&lng=` **without `town`** and `/api/private/district-overview?lat=&lng=` select matching rowids once and reuse them (`ROWID_CLAUSE`), cross town boundaries and never fall back to a whole town. `App._showMrtStation()` reuses `renderResults()` + `renderPrivateSummary()`, or `renderDistrictResults()` when no HDB flat within 800m sold in the last 12 months. Station coordinates are LTA exit midpoints (data.gov.sg "LTA MRT Station Exit"). Stations not yet open carry `"opens":"YYYY-MM-DD"` in `mrt_stations.json` and stay hidden everywhere until that date.

**Postal codes**: HDB blocks come from our own data (`resolveHdbPostalCode()`, 500m town view). Any other code goes to `lookupPostal()` in `server/postal.js`: OneMap search, which needs a login since Nov 2026 (`ONEMAP_EMAIL` / `ONEMAP_EMAIL_PASSWORD` in `.env`, Fly secrets and GitHub secrets; 3-day token renewed automatically), then the saved list `server/data/postcodes.json` (OpenStreetMap, ~60% of codes; rebuild with `node scripts/fetch-postcodes.js`) when OneMap is unavailable. `/api/resolve` returns `type: 'address'` with a `project` when it is a condo we have (opens the condo page); otherwise `App._showAddress()` shows sales within 800m. "Lookup unavailable" and "not a postal code" are separate answers. Never guess an HDB town from a road name.

**Private project positions**: URA gives most, not all, and drops some over time. `download_ura_data.py` fills the rest from `scripts/project_coords.csv`, then OneMap. Without a position a project is missing from the map and from MRT, street and address searches. After a good local `npm run download`, run `python scripts/download_ura_data.py --save-coords` and commit the file.

**Condo / Apartment**: URA's CONDOMINIUM and APARTMENT are one kind on screen (`App.displayType()`; popups "Condo/Apt"); the DB and API rows keep URA's label, and project pages show it as "URA category". `/api/private/district-overview` groups them (`PRIVATE_CARD_TYPE`) and returns `new_avg_psm` / `resale_avg_psm`, because new launches cost ~40% more than resales and are mostly labelled Apartment. `type_of_sale` holds URA codes: 1 new sale, 2 sub-sale, 3 resale. EC and landed stay separate.

**Street search** (`/street/<street-slug>`, noindex, not in the sitemap): everything within 300m of the nearest point of a street's *line*, never its midpoint. Lines live in `server/data/streets.json` (OpenStreetMap; rebuild by hand every few months with `node scripts/fetch-streets.js`, then deploy the API); a street without a line is measured from its own addresses. `streetKey()` in `server/streets.js` is the one spelling rule for HDB, URA, OSM and typed names. `?near_street=` on `/api/area-overview` and `/api/private/district-overview` uses `findNearStreet()`: addresses on the street always count, and `LANDED HOUSING DEVELOPMENT` (no house numbers) counts when at least half of its street is in range. Lists show the latest 3 sales per block/condo of any age (`latestSalesPerProject()`); medians and trends stay 12-month/5-year. 62 projects share a street's name: Enter opens the project, the suggestion opens the street via `App.search({ street: slug })`, so never re-run a street page from the input text.

**Startup resilience**: if `/api/status` or `/api/towns` fails at init, the SPA shows a retryable notice instead of a full-screen error; deep links that need the town list wait on `App._townsReady`.

**Feedback limits** (`POST /api/feedback`): message ≤4000 chars, honeypot `website` field, 5 per IP per hour (keyed on first `X-Forwarded-For`, forgeable on the Fly host directly) and a global cap of 200 rows per rolling 24h — the real bound on disk use.

**Nightly refresh fails loudly**: `download_data.py` / `download_ura_data.py` exit 1 and keep the existing DB / URA rows when any page or batch fails after retries, returns `success: false`, or yields fewer records than the reported total — the workflow then stops before `deploy:data`. A second guard step ("Verify row counts" in `.github/workflows/refresh-data.yml`) refuses to deploy a DB with fewer than 200k HDB / 100k URA rows.

**Historical dataset coverage**: `bto_launches.json` spans April 2001 → present (123 launches, 479 projects, incl. 5 SERS replacement projects in launches labelled "<Month Year> SERS"). Older entries deliberately allow null application dates, null coordinates (cancelled sites), null `resale_flat_type` rows, `(MONTH YEAR)`/`(PHASE N)` project-key suffixes for reused names, and letter-suffixed `launch_id`s (`2008-12a`/`2008-12b`) for same-month exercises — full rules in `.claude/skills/seed-bto-launch/references/schema.md`. Read it before touching BTO data or `launchStatus()`.

**Trend charts**: dual-line (blue HDB + purple private) for town/district searches; single line for project search. Y-axis is $/sqft (`avg_psm` converted by `App.psmToPsf`) — size-neutral. Trend % uses 3-month rolling avg at each end of the window.

**Frontend cache busting**: `public/_headers` sets `index.html` to `no-cache, must-revalidate`; JS/CSS to `max-age=31536000, immutable`. `?v=N` query strings on all local `<script>`/`<link>` tags. `npm run deploy` / `deploy:frontend` bump `N` automatically (`scripts/bump-version.js`, which also updates the number below) — don't bump it by hand. After the upload, `scripts/check-live.js` (`npm run check:live`) waits for the rollout and compares every live versioned file with `public/`; if it fails, run `npm run deploy:frontend` again. Don't request `?v=N` files on the live site during a deploy: that is what caches an old file under the new address. Current: `v=50`.

**Light/Dark theme**: `App.initTheme()` / `App.toggleTheme()` toggle `.dark` class on `<html>`. Anti-FOUC inline script reads `localStorage('theme')` before first paint. Map tiles swap between CARTO light/dark. Charts re-render on toggle.

**UI style guide**: `design.md` (repo root) defines the design tokens, component classes, dark-mode and mobile rules — read it before adding or restyling any UI.

**Testing**: 598 unit + integration tests in `tests/` (Vitest + supertest + fixture SQLite), plus 157 pytest tests in `tests/python/` for the data scripts (mocked HTTP, no real downloads; not run by `npm test` or the deploy scripts). 19 smoke tests in `tests/smoke/` hitting live API. Deploy scripts (`deploy`, `deploy:api`, `deploy:frontend`) all prepend `npm test &&` — failing tests block deploys.

**WAL checkpoint**: always run `PRAGMA wal_checkpoint(TRUNCATE)` on the SQLite DB before uploading to Fly.io. Otherwise data still in the WAL file is silently lost.

## Known Issues

- **Cold-start SEO fallback**: `fly.toml` sets `min_machines_running = 1`, so cold starts only happen on deploys/restarts; the edge cache + 503 path (see "SEO for bots") is the fallback for those. **Never send search crawlers a page with partial metadata**: it puts the homepage title and content on a deep URL. Only link-preview bots get that fallback.
