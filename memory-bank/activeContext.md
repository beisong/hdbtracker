# Active Context: WorthIt

> Condensed 2026-12-22; earlier detail is in git (`git log -p -- memory-bank/activeContext.md`).
> Keep it short: open work first, then one or two lines per shipped change. How features work belongs
> in `CLAUDE.md`; per-launch BTO detail belongs in the launch's `_curation_note` in
> `scripts/bto_launches.json`.

## Current Focus & Next Steps

- **Search indexing (the main open problem)**
  - Google (last checked 2026-11-04): 0 pages indexed; 820 "Discovered – not indexed", 36 "Crawled –
    not indexed". Backlinks are the biggest lever: `progress.md` § Backlink
    Playbook, data.gov.sg showcase first. The search-engine bugs in `FEATURES.md` Appendix B come next.
  - GSC "Request indexing" is manual, ~10–12/day; 11 URLs requested 2026-11-04. **Next**:
    `/hdb/hougang`, `/hdb/bukit-batok`, `/hdb/woodlands/4-room`, `/hdb/punggol/4-room`,
    `/hdb/yishun/4-room`, `/compare/pasir-ris-vs-tampines`, `/compare/ang-mo-kio-vs-bishan`,
    `/methodology`, `/check`.
  - Bing (2026-12-18): 610 pages in index, no crawl issues, 0 inbound links. Direct submissions are
    capped at 100/day; **remaining**: 128 `/private/` pages (by URA volume, ranks 73–200), then 124
    town × flat-type pages. IndexNow already pings every URL on each frontend deploy.
- **BTO upkeep**: re-run `python scripts/fetch_bto_blocks.py` every few months for projects reaching
  MOP (then an API deploy). Seed new launches with the `seed-bto-launch` skill.
- **Open bugs**: `FEATURES.md` Appendix B is the only list.
- **"Split unrecoverable" BTO rows**: Fernvale Court was fixed from a local blog post; others may be fixable the same way
  (resale data for sizes, local blogs / data.gov.sg "HDB Property Information" for the split).
- **Repeat every few months**: `node scripts/fetch-streets.js`, `node scripts/fetch-postcodes.js` (its download step has never been
  run), `python scripts/download_ura_data.py --save-coords` after a good local download.
- **Proposed, not built**: 8 feature ideas (`progress.md` § Feature Ideas); more internal links in bot HTML (town pages → `/compare/` and `/private/`;
  BTO and compare pages link to little else).
- **Deferred by choice**: splitting `server/index.js` (see `progress.md`); 404s
  for unresolved deep routes; trimming BTO sitemap URLs.
- **Ops reminder**: the GitHub Actions `FLY_API_TOKEN` (org token) expires ~**Jun 2027** — renew with
  `fly tokens create org`.

## Recent Changes (all deployed; live frontend `v=54`; older ones: `git log`)

- **2027-01-01 (v=54)**: a failed price check says so in the card, and only the newest check may change it; `/check` links add no extra history entries (rewritten in place, `_checkLink` replaces them), so Back leaves them.
- **2027-01-01 (v=53)**: a room button on a `/check` page checks the same price and flat again (`_val.checked`); a page that fails to load through Back/Forward hides the old page (`_hidePage`, `_shownAddress`).
- **2027-01-01 (v=52)**: map deal colours never compare an old lease with other leases (`dealMedians()` in `map.js`: type × tier, else HDB/private × tier, else fair). The tier-width bug (<75y) is logged.
- **2027-01-01 (API)**: postal pages work out the HDB trend and Most Popular from the 500m circle, like their prices (`/api/area-overview` uses `salesClause`).
- **2027-01-01 (v=51)**: 2007-11 Segar Meadows renamed `SEGAR MEADOWS (NOV 2007)`; edge 301s `/bto/segar-meadows` → `/bto/segar-meadows-nov-2007`; "Segar Meadows" now opens Jul 2011 (newest).
- **2027-01-01 (API)**: BTO phase pairs (Coralinus, Fernvale Vista, Jade Spring, The Coris) no longer share blocks: `manual` splits in `bto_project_blocks.json` from HDB per-block flat counts.
- **2026-12-31 (v=50)**: PR #16 only the newest search/link may change the page (`App._navigate`); room buttons reload the page on screen. PR #17 removed unused `/api/flat-types`, `/api/private/property-types` and dead code.
- **2026-12-31 (v=49)**: PRs #14–#15: map deal colours (freehold/unknown lease tiers), unnamed landed sales titled by street,
  two-street condos; postal searches cross town borders, condo 5-year change, district top projects, BTO rows with unknown
  type show under every room button. Fernvale Court (2005-09) split + prices recovered from a blog source.
- **2026-12-31 (v=48)**: PRs #11–#13 merged and deployed with a data refresh: one canonical per page, EC MOP years,
  results-page fixes (stale filters, late responses, condo labels), safe HDB rebuild, empty-URA-batch guard; shared BTO names
  open the newest launch (Jade Spring Phase 2 key now suffixed).
- **2026-12-29 (v=47)**: 5 SERS replacement projects in the BTO search (SkyParc, SkyOasis, SkyResidence @ Dawson, Dawson Vista,
  MacPherson Blossom); dropdown shows up to 6 BTO projects.
- **2026-12-24 (v=46)**: repeated landed sales dropped in `download_ura_data.py`; trailing-slash addresses redirect.
- **2026-12-24 (v=45)**: every postal code works (`server/postal.js`); private project
  positions saved in `scripts/project_coords.csv`.
- **2026-12-24 (v=43)**: Condominium + Apartment shown as one "Condo / Apartment" type;
  district cards split new sales from resales.
- **2026-12-24 (v=42)**: street search (`/street/<name>`, 300m from the street's line). Re-run
  `node scripts/fetch-streets.js` every few months.
- **2026-12-24**: deploys now check the live JS/CSS files (`scripts/check-live.js`).
- **2026-12-22 (v=40)**: MRT station search (`/mrt/<station>`, 800m);
  HDB postal codes from our own data; click an HDB price to check it; one map marker per searched block.

## Decisions Worth Remembering

- BTO project → block data: housingmap.sg's paid DB (~$972, unclear licence), property portals (no
  API, ToS) and data.gov.sg (no project names) were rejected; OneMap `BUILDING` names are used.
- 14 studio-only BTO projects (Golden ___ series, Kampung Admiralty) never show resales: 30-year
  lease, no open-market resale. BTO phases launched <3y apart share the whole precinct's blocks.
- `/api/*` must stay fetchable by Googlebot's renderer: use the noindex header, not `Disallow`.
- Cloudflare AI Crawl Control is set to "Do not block" (it was 403-ing ClaudeBot/PerplexityBot).
- Typing "landed" finds nothing (generic URA names are kept out of project lists): use district search + the type filter.
- 999-year leaseholds stay numeric in lease filters; only freehold gets its own bucket.

## BTO Dataset

| Era | Launches | Projects | Notes |
|---|---|---|---|
| 2001–2009 | 40 | 59 | Sparsest. Often min-only prices, approximate application dates, combined-type rows; 4 projects with null coords (cancelled / never built). |
| 2010–2015 | 42 | 173 | From Apr 2010 the brochures have no price table — unit counts from Maps&Plans block tables, prices from secondary sources. |
| 2016–2020 | 20 | 100 | Mostly housingmap.sg brochures (Annex A often unrecoverable). Aug 2020 `price_max` values are estimated (flagged in its `_curation_note`). |
| 2021–2026 | 21 | 147 | Official HDB Annex A press releases. Nov 2026 official since 2026-11-06 (7,964 flats incl. 256 CCA). |
| **Total** | **123** | **479** | `bto_launches_info/` archives 184 source PDFs (plus 29 HTML and 17 JPG captures) and 479 per-project notes. |

Conventions (full detail in CLAUDE.md and the `seed-bto-launch` skill):
- Pre-Oct-2024 projects keep the old classification labels (Non-Mature/Mature/PLH) — the badge
  falls back to neutral styling.
- Reused project names get a `(MONTH YEAR)` / `(PHASE N)` suffix on the `project` key (Redhill
  Peaks, Alexandra Peaks, Tanjong Tree Residences, Coralinus, Segar Meadows, …) because `project`
  is a global unique key.
- Same-month separate exercises use `launch_id` letter suffixes (`2008-12a` / `2008-12b`), never
  day numbers (string sort).
- "Offered vs built" cases (Sembawang RiverLodge, Corporation Tiara) record only units actually
  offered. Community Care Apartments are excluded from `flats[]`.
- Sources, in order: HDB Annex A PDF → housingmap.sg brochures (rasterized unit-mix tables, read
  as images) → HDB's legacy VSF microsite via Wayback (pre-2010) → secondary press. Don't trust
  housingmap.sg unit totals blindly — cross-check.
- Annex lettering and URL suffixes aren't stable across launches (e.g. `Annex-A-20250723.pdf`,
  admin details in Annex C for Oct 2025).

## Still-Relevant Gotchas

- **WAL checkpoint** before any DB upload (`PRAGMA wal_checkpoint(TRUNCATE)`), or data still in
  the WAL is silently lost; delete stale `-wal`/`-shm` on the server when swapping DBs.
- **Fly**: free machines auto-stop and SSH doesn't wake them (`fly machines start` + sleep first);
  `fly ssh console --command` doesn't run a shell — wrap multi-step commands in `sh -c '...'`;
  large SFTP uploads drop, so gzip first; the CI token must be an **org** token (deploy tokens
  can't issue SSH certs).
- **GitHub**: pushing workflow files needs the `workflow` OAuth scope + `gh auth setup-git`;
  `npm ci` needs an in-sync `package-lock.json`; cron auto-disables after 60 days of inactivity.
- **Cache busting**: `bump-version.js` (run by `deploy`/`deploy:frontend`) bumps `?v=N`
  automatically — don't hand-edit unless deploying another way.
- **OneMap**: silently rate-limits (empty / non-JSON responses) — keep ~1–1.5s between requests;
  road names are unabbreviated vs the DB's abbreviated streets.
- **Composio CLI** (`~/.local/bin/composio`): GSC property `sc-domain:worthit.canlah.app`; Bing site
  `https://worthit.canlah.app/`. If every run is `zsh: killed`, the binary is corrupted — reinstall
  with `curl -fsSL https://composio.dev/install | bash`.
- **Deploy permission**: never deploy unless asked; the user manages commits.
- **`resale.db` is replaced wholesale** on every refresh, so writable state lives in `feedback.db`.
- **Stale staging file**: a dropped SFTP can leave `/data/resale.db.new.gz`, which flyctl won't
  overwrite; `deploy:data` removes it first.
