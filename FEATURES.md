# FEATURES.md — WorthIt by feature

A map of the codebase by user-facing capability, not by folder. Each section: what it does, entry
points, key files & symbols, end-to-end data flow, invariants/gotchas, and **⚠ Unsure** items that
were not verified (read the code before relying on them).

Line numbers are approximate (taken 2026-12-18) — search for the symbol name if they have drifted.
Architecture overview, commands and deploy steps live in `CLAUDE.md`; this file does not repeat them.

**Contents**
1. [Search box, autocomplete & `/api/resolve`](#1-search-box-autocomplete--apiresolve)
2. [HDB town & town × room-group pages](#2-hdb-town--town--room-group-pages)
3. [Postal-code radius search](#3-postal-code-radius-search)
4. [Map, deal colours & MRT](#4-map-deal-colours--mrt)
5. [Town comparison](#5-town-comparison)
6. [Check My Price (valuation)](#6-check-my-price-valuation)
7. [Private project pages](#7-private-project-pages)
8. [District pages & town-page private panel](#8-district-pages--town-page-private-panel)
9. [BTO launch index](#9-bto-launch-index)
10. [BTO project page](#10-bto-project-page)
11. [BTO post-MOP resale](#11-bto-post-mop-resale)
12. [BTO data curation & seeding](#12-bto-data-curation--seeding)
13. [Same-origin API proxy](#13-same-origin-api-proxy)
14. [Bot SEO rendering & SPA head sync](#14-bot-seo-rendering--spa-head-sync)
15. [Sitemap, robots & crawl control](#15-sitemap-robots--crawl-control)
16. [SPA routing, GA4 & IndexNow](#16-spa-routing-ga4--indexnow)
17. [HDB data download](#17-hdb-data-download)
18. [URA private data download](#18-ura-private-data-download)
19. [Nightly refresh & deploy ops](#19-nightly-refresh--deploy-ops)
20. [App shell: startup, theme, feedback, cache-busting](#20-app-shell-startup-theme-feedback-cache-busting)
21. [Test suites](#21-test-suites)
- [Appendix A — things that must stay in sync](#appendix-a--things-that-must-stay-in-sync)
- [Appendix B — docs/code disagreements & suspected bugs](#appendix-b--docscode-disagreements--suspected-bugs)

---

## 1. Search box, autocomplete & `/api/resolve`

**What it does** — One input accepts a 6-digit postal code, HDB town (or partial), district
(`D15`, `District 15`), private project name, or BTO project name; a dropdown suggests towns,
districts, private projects and BTO projects; submit dispatches to the right results view.

**Entry points**
- UI: `#search-input`, `#search-btn`, `#autocomplete-dropdown` (`public/index.html` ~L149–163), `#new-search-fab` (~L615).
- URL: `/?q=<query>` (last fallback in `App.handleUrlRoute`).
- API: `GET /api/resolve` (`server/index.js` ~L674), `GET /api/towns` (~L642, loaded once),
  `GET /api/private/projects` (~L1164), `GET /api/bto/projects` (~L2137).

**Key files & symbols**
- `public/js/app.js`: `App.search` (~L687), autocomplete `onAcInput` / `fetchAcResults` / `renderAc` /
  `onAcKeydown` / `selectAc` / `hideAc` (~L2399–2518), `_openBtoBySlug`, `_showPrivateProject`, `_showBtoProject`.
- `public/js/api.js`: `API.resolve`, `API.searchPrivateProjects`, `API.searchBtoProjects`.
- `server/index.js`: `resolvePostalCode` (~L399, OneMap, 5s timeout), `matchRoadToTown` (~L422, town
  name in road, then `roadPrefixMap`), `matchRoadToTownViaDB` (~L509), `findDbStreets` (~L768),
  `compressStreetName` (~L749), `expandStreetName` / `streetAbbrevs` (~L1142).

**Data flow**
1. Typing → `onAcInput` (200ms debounce at ≥3 chars; shorter input fetches with no delay) →
   `fetchAcResults`: towns (client-side from `_towns`, matched both ways — `town.includes(q) ||
   q.includes(town)`, so "Bedok Residences" also suggests Bedok; ≤5) → districts (client-side match
   over `_districts`, which the server sends from `DISTRICT_LABELS` via `/api/towns`; ≤3) → private projects (≥3 chars,
   ≤5, `NOT_GENERIC_PROJECT`, by tx count) → BTO projects (≥2 chars, ≤3, `launch_id DESC`).
   `_acLatestQuery` drops stale responses.
2. `selectAc`: BTO items try `_openBtoBySlug` first; everything else → `App.search()`.
3. `App.search()`:
   - District regex `^(?:D(?:ISTRICT)?\s*)(\d{1,2})$` → `/api/private/district-overview` (no resolve). See §8.
   - Else `/api/resolve`: postal → `resolveHdbPostalCode` (own data) → else OneMap (401 without a token since late 2026) → `matchRoadToTown` → `matchRoadToTownViaDB`; non-postal →
     exact town → **exact BTO key** → word-boundary partial town → `resolved:false`.
   - `type:'bto'` → §10. Town → §2/§3. Unresolved non-postal → private project search (exact name
     else first hit) → §7. Unresolved postal with OneMap `building` → private project by building name.
4. `findDbStreets` (4-step cascade: raw → compressed → expanded → keyword) is **not** in resolve; it
   runs inside `/api/area-overview` only when lat/lng are missing (§3).

**Invariants / gotchas**
- Town names beat private projects: a project whose name is a town prefix resolves to the town even
  when picked from autocomplete (autocomplete routes it through `search()`).
- BTO resolve is exact-key only so "SEMBAWANG" isn't swallowed by "SEMBAWANG PORTICO".
- Partial town match returns `matches[0]` of an unordered `SELECT DISTINCT` — SQLite row order decides ties.
- `roadPrefixMap` is order-sensitive heuristics (LORONG→GEYLANG, CHANGI→TAMPINES, THOMSON→BISHAN…).

**⚠ Suspected bug (verified in code)**
- `matchRoadToTownViaDB` (~L530–545) queries `SELECT DISTINCT town FROM transactions` with **no**
  `dataset_source` filter. Private rows have `town = 'D<nn>'`, so a postal road whose keyword first
  hits a private street resolves to a private "town" like `D15`. Frequency in real data unknown.
  `matchRoadToTown` (~L425) is also unfiltered, but only matches if a road name literally contains
  "D15" etc. — practically never.

---

## 2. HDB town & town × room-group pages

**What it does** — Median price, median $/sqft, popular type, per-type price cards, P10–P90,
6m/1y/3y/5y trend %, HDB + private trend chart, histogram, filterable/sortable transaction list, and
a private-district panel. Five room buttons (All, 2/3/4/5+ RM); one selected →
`/hdb/<town>/<n>-room`.

**Entry points**
- Routes `/hdb/<town-slug>`, `/hdb/<town-slug>/<2|3|4|5>-room` (edge only allows `[2-5]-room`).
- `GET /api/area-overview?town=&flat_type=` (`server/index.js` ~L851–1139).
- UI: `.flat-type-btn[data-value]`, `#town-title`, `#stat-median`/`#stat-psf`/`#stat-range`/`#stat-popular`,
  `#price-type-cards`, `#p10`…`#p90`, `#trend-6m`…`#trend-5y`, `#trend-chart`, `#distribution-chart`,
  `#tx-search`/`#tx-filter-type`/`#tx-filter-storey`/`#tx-filter-lease`/`#tx-sort`,
  `#transactions-table`, `#transactions-cards`.

**Key files & symbols**
- `public/js/app.js`: `ROOM_GROUPS` (~L496), `LANDED_TYPES`, `_getFlatTypeParam`, `roomGroupOfHdb`,
  `roomGroupOfPrivate`, `roomGroupOfTx`, `roomFilterAllows` (~L504–548), `_updateFlatTypeUI`,
  `renderResults` (~L809), `applyTransactionFilters` (~L1229), `renderTransactionsTable` (~L1304),
  `compareLease`, `leaseBucket`, `sqmToSqft` / `psmToPsf`.
- `public/js/charts.js`: `Charts.renderTrendChart` (~L75), `renderDistributionChart`, `rerender`.
- `server/index.js`: `addFlatClause`, `median`, `percentile`, `trendPct` (~L353), `monthsAgoStr`,
  `FLAT_GROUPS` / `FLAT_TO_GROUP` / `flatGroupClause` / `FLAT_TYPE_SLUGS` (~L2388–2420), `slugToTown`.

**Data flow**
1. Route/search → `/api/resolve` → town. Deep links wait on `_townsReady` and preselect the group.
2. `_getFlatTypeParam()` expands groups to real types (5 RM+ → `5 ROOM,EXECUTIVE,MULTI-GENERATION`).
3. Server builds: `prices_by_type` + summary (12m, filtered, true medians in JS); `most_popular_type`
   (12m, unfiltered); percentiles (12m, `LIMIT 10000`); `trend_data` (60m, filtered by type, **not**
   by radius); `private_trend_data` (URA rows in `TOWN_TO_DISTRICTS[town]`); `price_trend` via
   `trendPct` (3-month avg at each end; ±2% 1y = rising/falling); histogram (21 bins, ≥$10k);
   `recent_transactions` (newest 200, lat/lng from `hdb_block_coords`).
4. `renderResults` fills cards/charts, sets `allTransactions`, `TransactionMap.load`,
   `updateSeoForSearch('hdb')`, then `loadPrivateSummaryForTown` (§8) for plain town searches.
5. Client filters (`applyTransactionFilters`): text, type, room group (private rows by floor area
   <65/65–85/85–110/110+ sqm, landed = 5 RM+), storey (01–06 / 07–18 / 19+), lease bucket
   (<60 / <80 / <95 / ≥95 / freehold), 10 sort options, pinned block first.
6. Room-button click with `currentTown` set re-runs the full `search()`.

**Invariants / gotchas**
- HDB `prices_by_type` **is** filtered by flat type (CLAUDE.md says price cards are unfiltered — only
  the private summary is).
- Trend chart/trend % are town-wide even on postal searches; cards/percentiles are radius-filtered.
- `trend_data.median_price` is actually `AVG(resale_price)`; chart uses `avg_psm`, displayed as $/sqft.
- Bot `/hdb/<t>/<ft>` SEO numbers use `AVG`; SPA shows true medians — can differ.
- `fmtPct` shows "--" for exactly 0%. Storey filter has no bucket above 59.

---

## 3. Postal-code radius search

**What it does** — Postal → OneMap → HDB transactions from blocks within 500m (latest 3 per block),
searched block pinned to top, Check My Price card, nearby private condos on the map.

**Entry points**
- Route `/postal/<6 digits>`; `/check/<postal>?price=` follows the same path (§6).
- `GET /api/area-overview?...&lat=&lng=` (or `&street=`), `GET /api/nearby-hdb` (~L1722–1833),
  `GET /api/valuation?postal=`, SEO `/postal/` branch (~L3084).

**Key files & symbols**
- `server/index.js`: `isSgCoord` (~L634), `findNearbyHdbBlocks` (~L832), `haversineM` (~L341), distance
  branch of area-overview (~L877–893), per-block window query (~L1054–1078), `seedHdbBlockCoords` (~L86).
- `public/js/app.js`: `search` (~L780–796; `currentPostalCode`, `pinnedBlock` from address regex), `renderResults` (~L912–935).
- `public/js/api.js`: `getAreaOverview` drops `street` when lat/lng exist; `getNearbyHDB`.

**Data flow**
1. `/api/resolve` → `{town, address, road, building, lat, lng}`.
2. `/api/area-overview` with coords → `findNearbyHdbBlocks(lat,lng,500)`: bbox prefilter on
   `hdb_block_coords`, exact haversine ≤500m, sorted, `dist_m` → `streetClause` on `block|street_name`.
   No coords → `findDbStreets(street, town)`.
3. `recent_transactions`: `ROW_NUMBER() OVER (PARTITION BY block, street_name)` ≤3, `LIMIT 400`, no time window.
4. Client renders "📍 Near …", pins the block, `loadValuationCard({postal})` (§6).
5. After `TransactionMap.load` resolves → `/api/nearby-hdb` → only `nearby_projects` used
   (`project_coords` ⨝ `transactions` on (project, street_name), haversine ≤800m, ≤40, 10 latest sales each).

**Invariants / gotchas**
- 3-per-block applies only when `streetClause` is set; town searches keep newest-200.
- `/api/area-overview` radius is fixed 500m — if no block is within 500m it **silently falls back to
  the whole town**. Only `/api/nearby-hdb` widens (500→1000→2000m).
- Radius query still requires `town = <resolved town>` (~L1064) — blocks across a town boundary are
  excluded. `/api/nearby-hdb` has no town filter, so the list and the nearby markers can disagree.
- "N nearby transactions" = 12m count; the list (3 per block, any date) can include older sales.
- Stale comments: area-overview (~L1092) and the `map.js` header still mention client-side geocoding — none exists.

**⚠ Unsure** — Whether excluding cross-town blocks is intended. `nearby_projects` (~L1784–1797) does
not apply `NOT_GENERIC_PROJECT` (verified), so generic names appear as condo markers — intent unknown.

---

## 4. Map, deal colours & MRT

**What it does** — Leaflet map with CARTO light/dark tiles; one circle per address coloured
green→blue→red vs local median $/sqm; purple ring for private; a pin for search point / project / BTO
site; optional MRT lines; every popup and mobile card gets "🚇 450m to X (CODE) · ~6 min walk".

**Entry points** — `#map-section`, `#map-container`, `#map-count`, `#mrt-toggle-btn`; row hover →
`highlightAddress`; static `public/data/mrt_stations.json`.

**Key files & symbols** — `public/js/map.js`: `TransactionMap` (`updateTheme`, `loadPreGeocoded`,
`loadBtoSite`, `addNearbyHDB`, `addNearbyProjects`, `load`, `render`, `highlightAddress`,
`getLeaseTier` ~L520, `getValueStyle` ~L531), `MrtNearest` (~L571–653, `WALK_M_PER_MIN = 80`),
`MrtOverlay` (~L659–811, `lineSegments`, `catmullRomSpline`).

**Data flow**
1. `load(tx, resolvedData)` keeps rows with lat/lng → `render` (destroys & rebuilds the map each call).
2. Medians computed per `flat_type|leaseTier` (buckets ≥5), per type, overall; newest sale per
   address compared via `getValueStyle` (ratio 0.70→1.00 green→blue, 1.00→1.30 blue→red, clamped).
3. Pin: BTO amber, private purple, else red. A postal search has no separate pin when its block has sales:
   that block's marker gets a red ring and holds both (`isSearchedBlock`). `MrtOverlay.restoreIfNeeded` after fit.
4. `addNearbyHDB` (private/BTO flows only, ≤200, own median, not hover-highlightable);
   `addNearbyProjects` no-ops if `!this.map` — must be chained after `load()`.
5. `MrtNearest.load()` fetches once (shared promise, resets on failure); `decoratePopup` hooks `popupopen`.

**Invariants / gotchas**
- No geocoding anywhere: rows without lat/lng are silently dropped.
- Three different "deal" measures: map (type × lease tier, tiers 75/95y), mobile-card dot (type
  median only), lease filter (`leaseBucket` 60/80/95). Thresholds not shared.
- `getLeaseTier(remaining_lease_years || 0)` (`map.js` ~L278, ~L329) puts **freehold (null) in the
  <75y "older" tier**, skewing deal colours (known open issue; ~35k URA rows in the local DB have null lease).
- Address key (`BLOCK STREET` uppercased) must match between `app.js` and `map.js` or hover breaks.
  `map.js` (~L76, ~L303) builds it without `|| ''`, `app.js` (~L1363) with — a row with no
  `street_name` gets "100 UNDEFINED" on the map but "100" in the table.
- `addNearbyProjects` keys markers by project name only — generic names on different streets overwrite each other.
- Town flow renders the map twice (HDB, then after private merge).
- **Station search** (`/mrt/<slug>`): `App.search` ("… MRT" suffix) → `App._showMrtStation` →
  `API.getStationOverview` → `/api/area-overview` and `/api/private/district-overview` with `lat`/`lng` only
  (`findNearbyPrivateProjects`, `hdbRowidsForBlocks`, `AREA_RADIUS_M`). Tests: `tests/integration/mrt.test.js`.
- MRT lines show by default on station pages only; the Show/Hide button overrides that until reload (`MrtOverlay.userChoice`).
- MRT lines depend on hand-written `lineSegments` ranges; new stations outside a range won't connect.

- **Street search** (`/street/<slug>`): `App.search({ street })` or a full name typed (`_showStreetNamed`) → `_showStreet` →
  `API.getStreetOverview` → `_renderArea` (shared with stations) → `findNearStreet` in `server/index.js`, distance maths in
  `server/streets.js`. `map.js` `render()` draws `resolvedData.lines`. Tests: `tests/integration/street.test.js`.
- **Street file** (`server/data/streets.json`): `node scripts/fetch-streets.js` asks Overpass (OpenStreetMap) once for every named
  street and prints which of our streets have no line. A 5xx means the shared server is busy: retry later.

**Station file** (`public/data/mrt_stations.json`, hand-maintained; nothing refreshes it automatically)
- **Positions**: midpoint of a station's exits in LTA's "LTA MRT Station Exit (GEOJSON)" on data.gov.sg
  (dataset `d_b39d3a0871985372d7e1637193335da5`). On 2026-12-22 every station over 100m out was corrected.
  Very new stations appear there under their code (`CC30`, `DT37 / TE31`), not their name.
- **Openings, codes**: LTA news releases for dates; Wikipedia station pages to cross-check codes and positions.
- **To update** (when LTA announces an opening or a code change; otherwise check about twice a year):
  1. Add one row: `name`, `lines`, `codes` (same order as `lines`), `lat`, `lng`. An interchange is one row.
  2. Not open yet → add `"opens":"YYYY-MM-DD"`; it appears by itself on that date.
  3. New highest code on a line → extend `MrtOverlay.lineSegments` (`map.js`) and the line lengths in the
     "only missing codes" test (`tests/unit/frontend.test.js`).
  4. Run `npm test` (catches duplicate codes, gaps and line/code mismatches), then deploy the frontend.
- **Left out on purpose**: Mount Pleasant (TE10), Marina South (TE21) and Bukit Brown (CC18) never opened; NS6 and NE2 are unused.

**⚠ Unsure** — Whether 0.70/1.30 colour thresholds are calibrated (undocumented).

---

## 5. Town comparison

**What it does** — 2–3 towns side by side (median price, median $/sqft, 1y change, 12m sales,
popular type), "Lowest $/sqft" badge, overlaid trend chart; add/remove town, switch room group; URL
canonicalised alphabetically.

**Entry points** — Route `/compare/<a>-vs-<b>[-vs-<c>][/<2-5>-room]`; `#compare-add-select` on HDB
results; `#compare-section`, `#compare-cards`, `#compare-trend-chart`, `#compare-share-btn`. No
dedicated API — one `/api/area-overview` per town.

**Key files & symbols**
- `public/js/app.js`: `COMPARE_FLAT_TYPES` (~L2118), `parseCompareRoute`, `buildComparePath`,
  `_townFromSlug`, `_showCompareButton`, `loadCompare` (~L2182), `renderCompareResults`, `renderCompareControls`.
- `public/js/charts.js`: `renderTrendChart({ canvasId, series })`.
- `server/index.js`: `parseCompareRoute` (~L2466), `comparePath`, `townCentroids`,
  `COMPARE_NEIGHBOURS = 3`, `COMPARE_MAX_PAIRS = 50`, `compareTownPairs` (~L2515), `compareSeoMetadata` (~L2549).

**Data flow** — Deep link or select → `loadCompare` (dedupe, sort by slug, 2–3 towns) →
`Promise.all(getAreaOverview)` → `renderCompareResults` (sets `currentTown = null`, hides other
sections; `replaceState` **only** when the current URL is the same comparison in a different order,
~L2280–2286; otherwise `updateSeoForSearch('compare')` pushes a new history entry). Bots →
`compareSeoMetadata` (invalid/duplicate towns → noindex; thin flat-type → canonical to all-types).

**Invariants / gotchas**
- Room slugs are only `2-room`…`5-room` (5 = 5 RM+). CLAUDE.md's "`2-room`…`executive`" is stale.
- Client slug match is exact `_slugify(town) === slug`; server `slugToTown` is looser — a URL the
  bot sees fine could leave a human on a blank home page. (Inferred, not run.)
- SPA 1y change = `trendPct` on monthly avg psm; SEO 1y change = median psm vs 12–24m window — can differ.
- Series colours are by position, not town.

---

## 6. Check My Price (valuation)

**What it does** — For one HDB block + asking price: fair value (median, P25–P75), Deal Score 0–100,
verdict, confidence, up to 20 comps. Before a price: "block facts" (types, standard areas, storey
ranges, estimated remaining lease) pre-fill chips.

**Entry points**
- Routes `/check` (focus input), `/check/<postal>?price=N` (auto-runs) — `App.handleUrlRoute` ~L195–211.
- `GET /api/valuation` (`server/index.js` ~L1842–2072): `postal` or `block`+`street`; optional `price`,
  `flat_type`, `storey_range`, `area_sqm`.
- UI: `#valuation-section`, `#val-price-input`, `#val-check-btn`, `#val-result`, chip rows
  `#val-type-chips` / `#val-area-chips` / `#val-storey-chips`; `.val-row-btn` on HDB rows (desktop: the price itself; mobile: a "💰 Check a price" button).
- SEO: canonical always `/check`; `/check/<postal>` is `noindex, follow`.

**Key files & symbols**
- `server/index.js`: `dealScore` (~L372), `computeStoreyFactor` (~L380), `monthsBetween`, `findNearbyHdbBlocks`.
- `public/js/app.js`: `parsePrice` (~L1459; "685k", "0.685m"), `loadValuationCard` (~L1495),
  `_renderValChips`, `submitValuation` (~L1606), `renderValuationResult`, `_pushCheckUrl` (~L1685), `checkLikeThis`.

**Data flow**
1. Opened by postal search, an HDB row price or 💰 button (`checkLikeThis`), or `/check/<postal>?price=` (sets
   `_pendingCheckPrice`, then `search()`).
2. No price → subject block from `hdb_block_coords` → all block HDB tx → lease now = the newest tx
   **that has lease data** (`remaining_lease_years != null`, ~L1882) minus months since it (vs
   `MAX(month)` of the whole table) → block facts.
3. With price (client validates 50k–5m; server too) → comps: same type, 12m, ladder 500m ±10y lease →
   1000m ±10y → 1000m any lease → town; `MIN_COMPS = 8`.
4. Storey buckets: town × type 24m avg psm (lease ±10y when known); `computeStoreyFactor` = 1 if a
   bucket has <10 sales, else clamped 0.9–1.1.
5. `fair_psm` = median adjusted psm; `deal_score = clamp(round(50 − 250 × deviation), 0, 100)`;
   ≥70 "Good deal", ≥45 "Fair price", else "Premium" (~L2034); confidence high (500m, lease-filtered, ≥15 comps) / medium / low (town).
6. `_pushCheckUrl` pushes `/check/<postal>?price=` (postal lookups only).

**Invariants / gotchas**
- Never uses `lease_commence_date` (fixture lacks it).
- Time windows use `MAX(month)` of the whole table (including URA rows).
- Storey-bucket query has no `dataset_source` filter — relies on flat_type never matching private types.
- Comps aren't area-filtered (psm only, scaled by subject area).
- Client default area on chip change (`_defaultAreaFor`, ~L1481): the server's most-common area when
  the chip is the server's default type, otherwise the middle of that type's sorted areas.
- 💰 (block+street) checks never push a shareable URL.

**⚠ Bug (verified)** — `_pendingCheckPrice` is only cleared on success (~L1524); after a failed
`/check/<postal>` link it auto-submits on the next successful postal search.

**⚠ Unsure** — Whether `hdb_block_coords.street_name` always matches `transactions.street_name`
spelling for 💰 lookups.

---

## 7. Private project pages

**What it does** — `/private/<slug>`: header, trend badge, avg price/psf, price cards per property
type × size group (12m), percentiles, histogram, 60m trend, latest 50 tx (freehold "∞"), map with
project pin + nearby HDB + nearby projects.

**Entry points** — Route `/private/<slug>` (`handleUrlRoute` ~L248–269); `GET /api/private/projects`
(~L1164); `GET /api/private/project-overview?project=|slug=` (~L1207); SEO `/private/` branch
(~L3371); sitemap top 200 projects.

**Key files & symbols**
- `server/index.js`: `GENERIC_PRIVATE_PROJECTS` (~L58), `NOT_GENERIC_PROJECT` (~L59),
  `PRIVATE_SIZE_GROUP` (~L62–68), `townToSlug` (~L2329), `privateSlugMap` / `privateSlugCache`, `slugToProject` (~L2366).
- `public/js/app.js`: `_showPrivateProject`, `renderPrivateResults` (~L1712), `privateSizeLabel`,
  `estimateBedrooms` (~L2310), `GENERIC_PRIVATE_PROJECTS` (~L2370), `privateAddress`, `coordKey`.
- `scripts/download_ura_data.py`: see §18.

**Data flow**
1. `getPrivateProjectOverviewBySlug` → `slugToProject`: exact `privateSlugMap()` (collision → more
   tx wins), else fuzzy `LIKE` excluding generics.
2. Server: project info (all time), coords, `prices_by_type` (12m, `GROUP BY flat_type, PRIVATE_SIZE_GROUP`),
   60m trend + `trendPct` (6m/1y/3y), latest 50, percentiles + histogram (≤5000 rows), district avg psm.
3. Not found → de-slug into the search box → `search()` (§1).
4. Render: cards via `privateSizeLabel` (landed/null → `estimateBedrooms`), rows via `privateAddress`,
   single-line trend, `updateSeoForSearch('private')`; map `loadPreGeocoded` → `getNearbyHDB` →
   `addNearbyHDB` + `addNearbyProjects`.

**Invariants / gotchas**
- Generic names (`LANDED HOUSING DEVELOPMENT`, `RESIDENTIAL APARTMENTS`) are excluded from project
  lists (autocomplete, top projects, slugs, sitemap, bot district pages) but still count in
  aggregates — and are **not** excluded from `/api/nearby-hdb` `nearby_projects` map markers (§3).
- Size cut-offs 65/85/110 sqm live in `PRIVATE_SIZE_GROUP` (server) and `roomGroupOfPrivate`
  (`app.js` ~L518–523), and must match `estimateBedrooms`.
- Remaining lease is measured at the sale (`parse_tenure(tenure, sale_year)`); freehold is null.
- Slug cache is per DB handle (refreshes on restart). Client slug regex must match `townToSlug`.
- `/api/private/projects` groups by (project, district) → cross-district project appears twice.

**⚠ Suspected bugs**
- Project-overview coords use `project_coords WHERE project = ?` and ignore `street_name` (verified,
  ~L1248) — a named project spanning streets gets one arbitrary pin.
- `projectInfo` selects bare `street_name` / `tenure` under `GROUP BY project` — arbitrary row.
- On private project **and** district pages `#stat-median` ("Median Price") shows the **average**.
  Private project pages only: `#stat-range` ("Price Range") shows the tenure string and `#trend-5y`
  is always "--" (district pages show a real range and 5y change, `app.js` ~L1100, ~L1136).
- `property_type` param is supported server-side but no UI passes it.

---

## 8. District pages & town-page private panel

**What it does** — `/district/<code>`: D01–D28 private summary, price cards, percentiles, histogram,
6m–5y trend, dual-line HDB + private chart, merged transaction list (≤200 private + ≤500 HDB), map of
private projects. Also: HDB town pages get a "Private Properties in This Area" panel.

**Entry points**
- Route `/district/<1–2 digits>` (`handleUrlRoute` ~L221–228 fills `D<nn>` → `search()`).
- `GET /api/private/district-overview` (~L1491, zero-pads), `GET /api/private/district-summary`
  (~L1374, ≤30 codes, **not** padded), `GET /api/private/property-types` (~L1704).
- UI: results elements as §7; panel `#private-summary-section`, `#private-summary-stats`, `#private-summary-projects`.

**Key files & symbols** — `server/index.js`: `TOWN_TO_DISTRICTS` (~L563), `DISTRICT_TO_TOWNS`,
`DISTRICT_LABELS` (~L602). `public/js/app.js`: `renderDistrictResults` (~L1059), `App.TOWN_TO_DISTRICTS`
(~L945, hand copy), `loadPrivateSummaryForTown`, `renderPrivateSummary`. `public/js/charts.js`
two-arg `renderTrendChart(hdb, private)`.

**Data flow**
1. District overview: 12m summary (0 → not found), top 20 projects, prices by type × size group, 60m
   trend + `trendPct` incl. 5y, percentiles (≤10k), latest 200 private, `project_coords` for the
   district, HDB trend + ≤500 HDB rows for `DISTRICT_TO_TOWNS[code]`; merged, sorted desc.
2. `renderDistrictResults` → dual-line chart, rows (private joined to coords via `coordKey`), `TransactionMap.load`.
3. Town panel: town-name search (not postal) → `getDistrictSummary(App.TOWN_TO_DISTRICTS[town])` →
   panel + private rows prepended to `allTransactions` → map reloaded.

**Invariants / gotchas**
- District HDB rows carry no lat/lng (no `hdb_block_coords` join) → district map shows private only.
- `/district/9` pushes a second history entry `/district/09`.
- Only D09 has no HDB towns in `TOWN_TO_DISTRICTS` → no HDB line there.
- `/api/private/property-types` has a client wrapper but no UI caller (tests only).

**⚠ Unsure** — District `top_projects` is fetched but **not rendered** by `renderDistrictResults`
(verified; only the town panel and bot SEO page show top projects) — intentional or regression?

---

## 9. BTO launch index

**What it does** — `/bto` lists every sales exercise newest first, with status badge
(upcoming/open/closed) and project cards (name, town, classification, units, price span, wait).

**Entry points** — Route `/bto`; `GET /api/bto/launches` (~L2086–2135); `#bto-index-section`; SEO
`/bto` branch (~L2879); sitemap.

**Key files & symbols** — `server/index.js` `launchStatus` (~L2079). `public/js/app.js`
`renderBtoIndex` (~L2083–2114). `public/js/api.js` `getBtoLaunches`.

**Data flow** — `SELECT * FROM bto_projects ORDER BY launch_id DESC, project` → group by launch
(status computed per request) → group by project (only non-empty `bto_label` rows become flats) →
client renders cards linking `/bto/<slug>` (slug from `display_name || project`).

**Invariants / gotchas**
- `launchStatus`: null/future start → upcoming; today ≤ end → open; else closed. "Today" is UTC, so
  status flips at 08:00 SGT.
- `launch_id` sorts as a string; same-month exercises use equal-length letter suffixes (`2008-12a`).
- Placeholder rows (`bto_label = ''`) show "TBD" / 0 units. Cards are plain links (full reload). No pagination.
- Sitemap omits placeholder-only projects; its "~40 projects" comment is stale.

**⚠ Bug (verified)** — `#bto-index-section` stays visible after searching from `/bto`: only the
compare view hides it (`app.js` ~L2205).

**⚠ Unsure** — `renderBtoIndex` has no try/catch (blank page on API failure via popstate?).

---

## 10. BTO project page

**What it does** — `/bto/<slug>`: header + status, repurposed stat cards (price range, wait,
classification, town), per-variant flat cards, "BTO vs nearby resale" table, map (orange pin, nearby
HDB + projects), post-MOP resale (§11). All but the header follow the room buttons.

**Entry points** — Route `/bto/<slug>`; edge `REDIRECTS` (7 renamed provisional slugs, 301);
`GET /api/bto/project-overview?slug=|project=` (~L2219–2320); `GET /api/nearby-hdb`; SEO `/bto/` branch
(~L2911–3082). UI: `#bto-comparison-container`, `#bto-resale-container`, plus shared result ids.

**Key files & symbols** — `server/index.js`: project-overview handler (local `MIN_COMPS = 5`,
`fetchBtoComps`), `slugToBtoProject` (~L2381). `public/js/app.js`: `_openBtoBySlug`, `_showBtoProject`,
`roomGroupsOfBto` (~L538), `renderBtoResults` (~L1851), `_renderBtoFiltered` (~L1891), `_loadBtoMap`
(~L1981, caches `this._btoNearby`). `public/js/map.js`: `loadBtoSite`, `isBto` pin branch.

**Data flow**
1. `slugToBtoProject`: exact `townToSlug(display_name || project) === slug`, no fuzzy fallback; miss → 404 → de-slug → `search()`.
2. Rows `WHERE UPPER(project) = ?`; per distinct `resale_flat_type`: comps 1000m → 2000m → town
   (12m, `MIN_COMPS = 5`, no lease band, no storey adj.); null lat/lng → straight to town.
   `discount_pct = round((1 − launchMid / resale_median) × 100)`.
3. Response adds `status`, `hdb_quoted_resale` (memory), `project_resale` (§11).
4. `renderBtoResults` → `_renderBtoFiltered` (flat cards, comparison rows, units, "Provisional" note)
   → `renderBtoProjectResale`; `_loadBtoMap` (pin → nearby fetch, skipped if user navigated away).
5. Room-button click re-runs `_renderBtoFiltered` + `_loadBtoMap`; flat type not put in the URL.

**Invariants / gotchas**
- `project` key must be globally unique (all lookups use it without `launch_id`); reused names get
  `(MONTH YEAR)` / `(PHASE N)` suffixes. Slug collisions would be resolved by unordered `SELECT DISTINCT`.
- SEO uses `WHERE project = ?` (case-sensitive) vs API `UPPER(project)` — safe while keys are uppercase.
- Comparison table (1000/2000m, MIN 5) and map markers (`/api/nearby-hdb` 500/1000/2000m) use different block sets.
- Only the first variant of a flat type is used for the discount.
- Projects whose `town` has no resale history (18 projects in TENGAH; the local DB has 0 TENGAH
  resales) fall through to a town basis with 0 comps → no comparison numbers.
- `roomGroupsOfBto`: Studio → 2 RM; "4-Room / 5-Room" → both 4 and 5. **Rows that vanish under any
  filter**: "3-Room / 4-Room (split unrecoverable)", null-type "5-Room Loft" and "3Gen", "Unit type unrecoverable".
- BTO price/stat cards *are* filtered (unlike other pages). 4 projects have null lat/lng → map hidden, town basis.
- `_onResultsShown()` must undo everything `renderBtoResults` changes.

---

## 11. BTO post-MOP resale

**What it does** — For projects past MOP, shows their own resales: per-type 12m (or all-time) median,
min–max, median $/sqft, change vs launch-price midpoint, and a tx table (10, "Show all" ≤200). Bot
page title becomes "<Project> Resale Prices — N Sales Since MOP".

**Entry points** — `btoProjectResale()` (`server/index.js` ~L2163–2217) feeding `project_resale`; UI
`#bto-resale-container`, `#bto-resale-rows`, `#bto-resale-more`; CLI
`python scripts/fetch_bto_blocks.py [--limit N] [--refresh] [--project NAME]`; env `BTO_BLOCKS_PATH`.

**Key files & symbols** — `server/index.js` `BTO_BLOCKS_PATH` / `BTO_PROJECT_BLOCKS` (~L38–50),
`BTO_MOP_REMAINING_LEASE = 95` (~L53). `public/js/app.js` `renderBtoProjectResale` (~L2007).
`scripts/fetch_bto_blocks.py` (`search_names`, `onemap_search`, `compress_street`, `norm_name`,
`REQUEST_GAP_S = 1.5`, `MOP_MONTHS = 60`, `LEASE_WINDOW = (1, 8)`). `scripts/bto_project_blocks.json`.

**Data flow**
1. Offline script: candidates with lat and launch + wait (default 48) + 60 months ≤ today, newest
   first, skipping existing / `manual` entries → `search_names` (strip suffixes, split `A & B`, `X I & II`)
   → OneMap exact `BUILDING` match (retries `ST`→`SAINT`, then a `THE ` prefix) → key by postal via
   `hdb_block_coords` else `(BLK_NO, compress_street(ROAD))` → drop blocks whose lease year is outside
   launch+1..+8 or belongs to a same-name exercise ≥3 years apart (`MIN_SPLIT_YEARS`, → `dropped`);
  blocks with **no** known lease year are kept → atomic save per project.
  (`search_names` also splits on commas, copying a trailing `@ X` to each part, ~L80–84.)
2. Server loads JSON into memory at startup (an **API deploy** ships changes).
3. `btoProjectResale`: HDB tx in those blocks (town-filtered, retry without town) → keep
   `remaining_lease_years < 95` → null if none → `by_type` + ≤200 newest tx.
4. Client filters by room group and renders.

Note: post-MOP `change_pct = median / launchMid − 1` (~L2196, midpoint falls back to `price_min`
when `price_max` is null) — a different formula from §10's comparison
`discount_pct = 1 − launchMid / resale_median` (~L2280, needs both min and max).

**Invariants / gotchas**
- MOP gate is remaining lease < 95y, not `lease_commence_date` — the comment at
  `scripts/fetch_bto_blocks.py` ~L43 says otherwise and is wrong (verified).
- JSON keys must equal `bto_projects.project` (uppercased). Manual entries (e.g. `PINNACLE @ DUXTON`)
  are never overwritten. `dropped` lists are review-only.
- A no-match project would be saved with `blocks: []` and skipped forever unless `--refresh`.
- Script needs a full local `resale.db` (with `lease_commence_date`) and live OneMap; it is **not** in the nightly workflow.
- SEO skips `btoProjectResale` for upcoming projects; the API always calls it.

---

## 12. BTO data curation & seeding

**What it does** — Hand-curated `scripts/bto_launches.json` (121 launches, 474 projects, 2001-04 →
2026-11) is the sole source of truth, seeded into `bto_projects` (one row per project × flat
variant); source PDFs and summaries are archived in `bto_launches_info/`.

**Entry points** — `python scripts/download_data.py` → `seed_bto_projects()` (~L318); server startup
`seedBtoProjects()` (~L131, only if the table is missing); skill `.claude/skills/seed-bto-launch/`
(`SKILL.md`, `references/schema.md`).

**Key files & symbols** — `scripts/bto_launches.json` (launch: `launch_id`, `label`,
`application_start/end`, `sources`, `_curation_note`, `projects`; project: `project`,
`display_name`, `town`, `classification`, `location_desc`, `lat`, `lng`, `waiting_months`, `flats`,
`hdb_quoted_resale`, `_curation_note` — `_provisional_note` is in the schema doc but unused today;
flat: `bto_label`, `resale_flat_type`,
`floor_area_sqm`, `units`, `price_min/max`). `server/index.js` `BTO_LAUNCHES_JSON` / `HDB_QUOTED_RESALE`
(~L26–36). `tests/fixtures/seed.js` (fixture `bto_projects`).

**Data flow** — Curator edits JSON + writes `bto_launches_info/<launch_id>-<slug>.md` → nightly
rebuild drops/recreates `bto_projects` → upload → server reads table; `hdb_quoted_resale` comes from
the in-memory JSON.

**Invariants / gotchas**
- A code deploy does **not** refresh `bto_projects` (table exists) but **does** refresh
  `HDB_QUOTED_RESALE` and `BTO_PROJECT_BLOCKS` — they can disagree until the next nightly rebuild.
- BTO rows never go into `transactions`. `resale_flat_type` and `town` must exactly match `transactions` values (or be null).
- Never scrape `homes.hdb.gov.sg`.
- `SKILL.md:10` says "back to Feb 2021"; its own L218, the data and CLAUDE.md say April 2001.
- Schema rule broken: reused names must suffix **both** keys, but 2008-03 `JADE SPRING @ YISHUN` has
  no suffix while its 2007-12 twin is `JADE SPRING @ YISHUN (PHASE 1)` (display name says Phase 2).

**⚠ Unsure** — `.html` / `.jpg` files in `bto_launches_info/` don't follow the documented naming; not checked against the skill.

---

## 13. Same-origin API proxy

**What it does** — The SPA calls `/api/*` on its own origin; the Cloudflare edge forwards to
`https://worthit-api.fly.dev` (Googlebot's renderer couldn't fetch cross-origin). Every API response
gets `X-Robots-Tag: noindex, nofollow`.

**Entry points** — `functions/[[path]].js` `onRequest` → `proxyApi` (~L239–270), first branch.
Locally Express serves `/api/*` directly.

**Key files & symbols** — `functions/[[path]].js` `API_BASE` (~L11), `proxyApi`. `public/config.js`
`API_BASE = ''`. `public/js/api.js` `API.baseUrl`. `server/index.js` X-Robots-Tag middleware (~L16–19).

**Data flow** — Copy headers, drop `host`, overwrite `x-forwarded-for` with `cf-connecting-ip` →
fetch upstream (`redirect: 'manual'`, body only for non-GET/HEAD) → strip `content-encoding` /
`content-length`, set X-Robots-Tag → pass status/body; network error → 502 `Retry-After: 30`.

**Invariants / gotchas**
- Don't point `API_BASE` at Fly. Don't `Disallow: /api` in robots (header-only by design).
- XFF overwrite only protects the feedback limiter via the edge; the Fly host can still be hit directly.
- No timeout/AbortController on the proxy; no explicit caching. No unit test for `proxyApi`.

**⚠ Unsure** — Whether non-GET body streaming needs `duplex` in the Workers runtime (POST `/api/feedback` not tested end to end).

---

## 14. Bot SEO rendering & SPA head sync

**What it does** — Crawlers/AI/link-preview bots get `index.html` with title, description, robots,
canonical, OG and JSON-LD injected and `#seo-content` replaced with server HTML. The SPA mirrors the
same title/description after each client-side navigation.

**Entry points** — Edge bot branch in `onRequest` (~L366–408); `GET /api/seo/metadata?route=[&head=1]`
(`server/index.js` ~L2763–3616); `App.updateSeoForSearch` (~L318), `App._applySeoMetadata` (~L364).

**Key files & symbols**
- `functions/[[path]].js`: `META_TIMEOUT_MS = 8000`, `META_CACHE_TTL = 86400`, `PREVIEW_BOT_PATTERNS`
  / `isPreviewBot`, `BOT_PATTERNS` / `isBot`, `escapeAttr`, `injectMeta` (~L87), `injectContent`, `fetchSeoMetadata` (~L201).
- `server/index.js` metadata branches: home (~L2788), `/compare/`, `/check` (~L2870), `/bto` (~L2879),
  `/bto/<slug>` (~L2913), `/postal/` (~L3085), `/hdb/<t>/<ft>` (~L3101), `/hdb/<t>` (~L3221),
  `/private/` (~L3371), `/district/` (~L3498); soft-404 guard (~L3597); `head=1` trim (~L3604).
- `public/index.html` static head defaults and `<section id="seo-content">`.

**Data flow**
1. Bot UA on a valid SPA route → `fetchSeoMetadata`: edge Cache API hit, else fetch with 8s abort;
   payload without `title` = failure; complete payloads cached 24h (`waitUntil`).
2. Server: homepage defaults → route branch → soft-404 guard (deep route + DB up + canonical still
   `/` → `noindex, follow`) → `head=1` drops `content_html` / `json_ld`.
3. Edge: `injectMeta` + `injectContent` on `/` from ASSETS → 200, `max-age=3600`.
4. Failure: crawlers → 503 + `Retry-After: 300`; preview bots → page with only canonical injected.
5. SPA: `updateSeoForSearch` pushes path, sets canonical/og:url, `_applySeoMetadata` fetches and applies title/description/OG.

**Invariants / gotchas**
- Never call `injectMeta` with a partial object (caused `<title>undefined</title>` + GSC "not indexed").
- Edit titles only in server branches (exception: `_pushCheckUrl` sets its own `document.title`).
- `_applySeoMetadata` ignores `meta.robots`, JSON-LD and `#seo-content`.
- Edge cache has no purge — bots see numbers up to 24h stale after a data refresh.
- `escapeAttr` escapes only `"`; other fields inserted raw via `String.replace` (`$` patterns in prices — probably harmless, not verified).
- `og:image` never overridden; `og:*` only replaced, never added. Preview-bot list must stay a subset of `BOT_PATTERNS`.
- Edge comment (~L14) says `min_machines_running = 0`; `fly.toml` says 1.

**⚠ Suspected bugs**
- `public/js/api.js` defines `getSeoMetadata` **twice** (L121 with `head=1`, L151 without — verified);
  the later wins, so the SPA downloads full bot payloads on every navigation. CLAUDE.md says it uses `head=1`.
- Trailing-slash bot URLs (`/hdb/bedok/`): the edge strips the slash only for its 404 check
  (`routePath`, ~L353) and sends the raw `url.pathname` to `/api/seo/metadata` (~L367).
  `slugToTown("bedok/")` finds nothing → homepage defaults (with a title) + soft-404 `noindex`, which
  the edge caches 24h. Verified in code; not checked whether Cloudflare Pages redirects trailing
  slashes before the function runs.
- (Not a bug: with no DB, the DB guard answers `/api/seo/metadata` with a 503 that has no `title`, so
  the edge treats it as a failure and caches nothing.)

---

## 15. Sitemap, robots & crawl control

**What it does** — `/sitemap.xml` built at the edge from `/api/seo/sitemap`; `robots.txt`; real 404
for unknown extension-less paths; 301s for renamed BTO slugs; static E-E-A-T pages.

**Entry points** — Edge `onRequest` order: `/api/*` → `/robots.txt` (~L284) → `/sitemap.xml` (~L298) →
`STATIC_PAGES` (~L340) → file-extension → ASSETS (~L347) → `REDIRECTS` (~L354) → `SPA_ROUTE_PATTERNS`
404 (~L358) → bot branch → SPA. Server `GET /api/seo/sitemap` (~L2647).

**Key files & symbols** — `functions/[[path]].js` `SPA_ROUTE_PATTERNS` (~L56–67), `REDIRECTS`,
`SITEMAP_TIMEOUT_MS = 5000`, `STATIC_PAGES`, inline `aiBots`. `public/robots.txt`. `public/about.html`,
`methodology.html`, `data-sources.html`. `server/index.js` `sitemapCache`, `sumByGroup`, `compareTownPairs`.

**Data flow** — Sitemap: API 503 / empty `urls` → edge 503 (`Retry-After: 3600`), never an empty
sitemap. Server list: home, 3 static pages, `/check`, towns, town × group (≥5 sales/24m), 28
districts, top 200 non-generic projects, `/bto`, BTO projects with non-empty `bto_label`, ≤50 compare
pairs. `lastmod` = `MAX(month)-01` for resale pages; `/bto` uses today, BTO projects use
`application_start` (or today if null) (~L2729–2742).

**Invariants / gotchas**
- Production `/robots.txt` comes from the edge; `public/robots.txt` is only served locally — keep both in sync by hand (they match today).
- A new SPA route shape **must** be added to `SPA_ROUTE_PATTERNS` or it 404s for everyone.
- `/executive` routes 404 (patterns only allow `[2-5]-room`). Unresolvable deep routes stay 200 + server noindex.
- Server `sitemapCache` is in-process, cleared by restart (`deploy:data` restarts).
- Locally `/sitemap.xml` falls through to the SPA catch-all.

---

## 16. SPA routing, GA4 & IndexNow

**What it does** — Deep links → searches/renders; results reflected via `pushState` (compare uses
`replaceState`); back/forward via `popstate`; GA4 `page_view` per route change plus custom events;
after each frontend deploy every sitemap URL is submitted to IndexNow.

**Entry points** — `App.init()` registers `popstate` + calls `handleUrlRoute()` (~L131–143); gtag
snippet `public/index.html` ~L45–52 (`G-WGC8D0FRSQ`); `scripts/indexnow-ping.js` (chained on
`deploy` / `deploy:frontend`); key file `public/a464a4c238872496dcaa8d33718f8e13.txt`.

**Key files & symbols** — `public/js/app.js`: `track` (~L19), `handleUrlRoute` (~L147–275),
`updateSeoForSearch`, `_pushCheckUrl`. Events: `search`, `search_failed`, `view_results`,
`select_flat_type`, `filter_transactions`, `click_outbound`, `share`, `feedback_open`,
`feedback_submit`, `valuation_open`, `valuation_check`, `valuation_result`, `compare_start`.
`scripts/indexnow-ping.js`: `INDEXNOW_KEY`, `HOST`, `fetchSitemap` (5 retries × 5s), `main`.

**Data flow** — `handleUrlRoute` order: `/compare/` → `/hdb/` (both await `_townsReady`, re-check
pathname) → `/check` → `/check/<postal>` → `/postal/` → `/district/` → `/bto` → `/bto/<slug>` →
`/private/<slug>` → `/?q=`. IndexNow: fetch live sitemap (`fetchSitemap(retries = 5)` = up to 6
attempts, 5s apart) → POST all `<loc>` to `api.indexnow.org` → any failure logs and exits 0.

**Invariants / gotchas**
- Never delete the IndexNow key file (403 `SiteVerificationNotCompleted` without it).
- Nightly data refresh does not ping IndexNow — only frontend deploys do.
- `page_view` is sent from three places: `popstate` (pathname only, ~L136), `updateSeoForSearch`
  (~L351) and `_pushCheckUrl` (~L1691). Only `_pushCheckUrl` ever includes a query string (`?price=`).
- `updateSeoForSearch` hard-codes `https://worthit.canlah.app` (not `SEO_BASE_URL`).

**⚠ Unsure** — If GA4 "enhanced measurement: history changes" is on, manual `page_view`s double-count
(GA admin, not in repo). `/check/<postal>?price=` deep links may push both `/postal/<code>` and
`/check/…` history entries (inferred). IndexNow batch-size limit vs sitemap size not checked.

---

## 17. HDB data download

**What it does** — Rebuilds `server/db/resale.db` from data.gov.sg HDB resale (2017→), seeds
`hdb_block_coords` from CSV + OneMap for gaps, seeds `bto_projects`.

**Entry points** — `npm run download-hdb` / `npm run download` (via `scripts/run-python.js`);
nightly workflow; server fallback `seedHdbBlockCoords` / `seedBtoProjects` at startup.

**Key files & symbols** — `scripts/download_data.py`: `DATASETS`, `BATCH_SIZE = 10000`,
`MAX_ATTEMPTS = 3`, `fetch_page` (~L41), `download_dataset` (~L67), `parse_remaining_lease`,
`storey_midpoint`, `create_database` (~L144), `seed_hdb_block_coords` (~L279), `seed_bto_projects`
(~L318), `geocode_missing_hdb_blocks` (~L389), `main` (~L455). `scripts/hdb_blocks.csv` (~12.4k rows,
`#` comment line first).

**Data flow** — Page `datastore_search` (retries; `success:false` = error) → short count / missing
total → `sys.exit(1)` **before** touching the DB → `create_database` deletes old DB, creates
`transactions` + indexes, inserts (`dataset_source='primary_2017_2026'`) → CSV block coords
(`INSERT OR IGNORE`) → OneMap for missing blocks (0.4s gap) → drop+recreate `bto_projects` → `PRAGMA optimize`.

**Invariants / gotchas**
- `town_stats` / `monthly_medians` / `storey_adjustments` are **no longer built** (removed in
  `97fe22a`; a pytest asserts their absence).
- Fail-loudly covers only the download phase; once `create_database` starts the old DB is already
  deleted, so a later exception leaves a partial DB (still exits non-zero).
- HDB geocoding has no time budget (URA has 600s) — could push the 30-min workflow limit.
- Server-side seeds run only when the table is missing; the JS CSV parser is naive (fine for today's CSV).

---

## 18. URA private data download

**What it does** — Adds URA private transactions (4 batches) as `dataset_source='URA_PRIVATE'`,
stores project coords (SVY21 → WGS84) keyed `(project, street_name)`, OneMap-geocodes the rest.

**Entry points** — `npm run download-ura` (needs `URA_API_ACCESS_KEY` env or `.env`); second step of
`npm run download`.

**Key files & symbols** — `scripts/download_ura_data.py`: `GENERIC_PROJECT_NAMES` (~L24),
`get_ura_access_key`, `get_daily_token`, `download_batch(_with_retry)`, `parse_contract_date`,
`parse_tenure` (~L135), `parse_floor_range`, `add_columns_if_needed` (~L183, incl. `project_coords`
PK migration), `save_project_coords` (~L235), `insert_transactions` (~L275),
`geocode_missing_projects` (~L410, `GEOCODE_BUDGET_SECS = 600`).

**Data flow** — DB must exist → token → download all 4 batches into memory (any failure → exit 1, DB
untouched) → add columns / migrate → one transaction: DELETE all URA rows, insert
(`town = 'D<nn>'`, `block` and `project` = project name, `flat_model` = tenure) + coords → commit
(rollback keeps old rows) → geocode missing (generic names query street only) → indexes.

**Invariants / gotchas**
- `parse_tenure`: freehold → null lease; leasehold → remaining at sale year, clamped ≥0.
- Generic names span hundreds of streets — hence the `(project, street_name)` key.
- No short-count check for URA (no total to compare).
- `server/index.js` L22–24 (`URA_ACCESS_KEY`, `uraToken`, `uraTokenExpiry`) are dead code (verified).

---

## 19. Nightly refresh & deploy ops

**What it does** — GitHub Actions rebuilds the DB nightly, checks row counts, hot-swaps it onto the
Fly volume; npm scripts deploy API (Fly) and frontend (Cloudflare Pages).

**Entry points** — `.github/workflows/refresh-data.yml` (cron `0 19 * * *` = 03:00 SGT, manual
dispatch, 30-min timeout); `package.json` scripts `download*`, `deploy`, `deploy:api`,
`deploy:frontend`, `deploy:data`, `feedback`; `GET /api/status`; DB-guard middleware.

**Key files & symbols** — `scripts/run-python.js` (`ensureVenv`, `ensureDeps` — pip installs every
run), `scripts/deploy-frontend.js`, `scripts/bump-version.js`, `Dockerfile`, `.dockerignore`,
`fly.toml`; `server/index.js` DB open (~L70–84), `/api/status` (~L258), DB guard (~L306–314).

**Data flow** — `npm run download` → "Verify row counts" (≥200k HDB, ≥100k URA) → `deploy:data`
(start machine → WAL checkpoint → gzip → sftp → gunzip + `mv` → restart). Code deploys:
`deploy:api` = test + `fly deploy`; `deploy:frontend` = test + bump + wrangler + IndexNow; `deploy` = all.

**Invariants / gotchas**
- `deploy:data` hard-codes machine id `e7845746c2d918`.
- `bump-version` edits `index.html` + `CLAUDE.md` before deploy steps that may fail (harmless skipped number).
- `deploy-frontend.js` exits `result.status ?? 0` — a signal-killed wrangler reports success.
- `/api/status` and `POST /api/feedback` sit before the DB guard; other `/api/*` → 503 without a DB.
  `/api/status` always returns HTTP 200 and exposes `db_path`.
- Workflow Node 24 vs Docker Node 20.

**⚠ Unsure** — Whether `auto_stop_machines = "stop"` + `min_machines_running = 1` can still stop
the single machine (`deploy:data` starts it defensively).

---

## 20. App shell: startup, theme, feedback, cache-busting

**What it does** — Retryable notice when `/api/status` or `/api/towns` fail at load; light/dark theme
without flash; feedback modal into a separate `feedback.db`; `?v=N` asset cache-busting.

**Entry points** — `App.init()` (~L24–144); `#theme-toggle`; `#feedback-btn`, `#feedback-modal`,
`#feedback-form`, `#feedback-website` (honeypot); `#init-notice` (runtime); `POST /api/feedback`
(~L274); `npm run feedback`.

**Key files & symbols** — `public/js/app.js` `_townsReady`, `_townsLoaded`, `openFeedback` /
`submitFeedback`, `initTheme` / `toggleTheme` (~L660–685). `public/index.html` anti-FOUC script
(~L38–42). `public/js/map.js` `updateTheme`, `public/js/charts.js` `rerender`. `server/index.js`
`FEEDBACK_DB_PATH`, `FEEDBACK_PER_IP_LIMIT = 5`, `FEEDBACK_DAILY_CAP = 200`,
`feedbackRateLimited`, `feedbackGlobalCapReached`. `public/_headers`. `scripts/read-feedback.js`.

**Data flow**
- Startup: `Promise.allSettled([status, towns])` → `total_transactions === 0` is fatal on first load
  only (~L105); on a retry it just keeps the notice (`applyStatus` returns false, ~L39). Other
  failures → notice + one auto-retry after 3s, then a Retry button (retries only what failed).
- Feedback: no `feedback.db` → 503; honeypot → fake OK; empty / >4000 chars → 400; global cap or
  5/IP/h → 429; insert (failure → 500).

**Invariants / gotchas**
- `feedback.db` is separate so data refreshes don't wipe it; per-IP limiter is in-memory and records a hit before the insert.
- `_townsReady` never rejects — a `/hdb/` or `/compare/` deep link waits until towns load.
- `config.js` isn't under the immutable `/js/*` cache rule.
- Never bump `?v=N` by hand.

---

## 21. Test suites

**What it does** — Vitest unit + integration against a fixture SQLite built per run; pytest for data
scripts (mocked HTTP); smoke tests against live API.

**Entry points** — `npm test` (excludes smoke), `npm run test:unit|integration|watch`,
`npm run test:smoke[-local]`, `python3 -m pytest tests/python -q` (not run by deploys).

**Key files & symbols** — `vitest.config.js` (`test.env` sets `DB_PATH`, `FEEDBACK_DB_PATH`,
`BTO_BLOCKS_PATH`), `tests/setup/global.mjs`, `tests/fixtures/seed.js` (`createFixtureDb`, 51 tx),
`tests/fixtures/bto_project_blocks.json`, `tests/helpers/createApp.js`, `tests/unit/{helpers,frontend,charts,edge}.test.js`,
`tests/integration/*.test.js`, `tests/python/*`, `tests/smoke/api.smoke.test.js`.

**Invariants / gotchas**
- `DB_PATH` must be set before `server/index.js` is required (it opens the DB at load).
- Fixture `transactions` schema lacks `id`, `lease_commence_date`, `storey_midpoint` — server code must not depend on them.
- Adding fixture rows → update the count (51) and `latest_month` in `tests/integration/status.test.js`.
- `feedback.test.js` global-cap test must run last (order-dependent).
- Untested: server-side seed fallbacks, the no-DB 503 guard, `proxyApi`.

---

## Appendix A — things that must stay in sync

| What | Copies |
|---|---|
| Room groups | `ROOM_GROUPS` (app.js) · `FLAT_GROUPS` (server) |
| Room slugs 2–5 | `FT_BY_SLUG`, `FT_SLUG`, `COMPARE_FLAT_TYPES` (app.js) · `FLAT_TYPE_SLUGS` (server) · `SPA_ROUTE_PATTERNS` (edge) |
| Generic private names | `GENERIC_PRIVATE_PROJECTS` (server) · `App.GENERIC_PRIVATE_PROJECTS` (app.js) · `GENERIC_PROJECT_NAMES` (download_ura_data.py) |
| Private size cut-offs 65/85/110 | `PRIVATE_SIZE_GROUP` (server) · `roomGroupOfPrivate`, `estimateBedrooms` (app.js) |
| Lease bands | `getLeaseTier` 75/95 (map.js) · `leaseBucket` 60/80/95 (app.js) — deliberately different? |
| Town → districts | `TOWN_TO_DISTRICTS` (server) · `App.TOWN_TO_DISTRICTS` (app.js) |
| Slug function | `townToSlug` (server) · client slug regex in `updateSeoForSearch` / `renderBtoIndex` |
| robots.txt | edge generator · `public/robots.txt` |
| Bot lists | `PREVIEW_BOT_PATTERNS` ⊂ `BOT_PATTERNS` (edge) |
| BTO keys | `bto_launches.json` `project` · `bto_project_blocks.json` keys · `bto_projects.project` |
| Map address key | `addrKey` (app.js, uses `street_name \|\| ''`) · `BLOCK STREET` key (map.js, does not — mismatch when street is null) |

## Appendix B — docs/code disagreements & suspected bugs

All items below were checked against the code on 2026-12-18 (code read only — the app was not run).

**Bugs / behaviour worth fixing**
- Trailing-slash bot URLs get homepage metadata + `noindex`, cached 24h at the edge (§14) — riskiest SEO item.
- `public/js/api.js` defines `getSeoMetadata` twice — `head=1` is never sent (§14).
- `matchRoadToTownViaDB` doesn't exclude URA rows — a postal can resolve to `D<nn>` (§1).
- Postal radius search keeps `town = ?`; `/api/nearby-hdb` doesn't — they disagree at town borders (§3).
- `nearby_projects` map markers include generic project names (§3, §7).
- Private project coords looked up by project only, ignoring `street_name` (§7).
- `#stat-median` shows the average on private + district pages; `#stat-range` = tenure and `#trend-5y` = "--" on private project pages (§7).
- District `top_projects` fetched but not rendered in the SPA (§8).
- Freehold falls in the oldest lease tier on the map, skewing colours (§4).
- Map address key yields "… UNDEFINED" when `street_name` is null (§4).
- `_pendingCheckPrice` survives a failed `/check/<postal>` link and auto-submits later (§6).
- `#bto-index-section` stays visible after searching from `/bto` (§9).
- BTO rows with null/unmapped flat types vanish under any room filter (§10).
- TENGAH BTO projects get no resale comparison (0 town resales) (§10).
- `deploy-frontend.js` exits 0 when wrangler is killed by a signal (§19).
- HDB rebuild deletes the DB before fallible steps; HDB geocoding has no time budget (§17).
- Dead URA token vars in `server/index.js` L22–24 (§18).
- Data: 2008-03 `JADE SPRING @ YISHUN` key lacks the required suffix (§12).

**Stale docs and comments**
- CLAUDE.md says the SPA calls `/api/seo/metadata?…&head=1` — it doesn't (duplicate function above).
- `functions/[[path]].js:14` says `min_machines_running = 0`; `fly.toml` sets 1.
- `scripts/fetch_bto_blocks.py:43` says MOP uses `lease_commence_date`; server uses remaining lease < 95.
- `server/index.js` ~L1092 and the `map.js` header still mention client-side geocoding.
- Sitemap comment "~40 BTO projects, no cap needed" — there are ~474.

**Checked and not a bug**
- No-DB metadata is **not** cached: the DB guard returns a 503 without `title`, which the edge refuses to cache (§14).
- `matchRoadToTown` lacks a URA filter too, but only matches roads literally containing "D<nn>" — practically never (§1).
