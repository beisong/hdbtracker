# Active Context: WorthIt

> Condensed 2026-12-22; earlier detail is in git (`git log -p -- memory-bank/activeContext.md`).
> Keep it short: open work first, then one or two lines per shipped change. How features work belongs
> in `CLAUDE.md`; per-launch BTO detail belongs in the launch's `_curation_note` in
> `scripts/bto_launches.json`.

## Current Focus & Next Steps

- **Search indexing (the main open problem)**
  - Google (last checked 2026-11-04): 0 pages indexed; 820 "Discovered – not indexed", 36 "Crawled –
    not indexed". Two technical causes are fixed (API proxy 2026-09-26, cold-start titles
    2026-10-24), so backlinks are the biggest lever: `progress.md` § Backlink Playbook,
    data.gov.sg showcase first.
  - GSC "Request indexing" is manual, ~10–12/day; 11 URLs requested 2026-11-04. **Next**:
    `/hdb/hougang`, `/hdb/bukit-batok`, `/hdb/woodlands/4-room`, `/hdb/punggol/4-room`,
    `/hdb/yishun/4-room`, `/compare/pasir-ris-vs-tampines`, `/compare/ang-mo-kio-vs-bishan`,
    `/methodology`, `/check`.
  - Bing (2026-12-18): 610 pages in index, no crawl issues, 0 inbound links. Direct submissions are
    capped at 100/day; **remaining**: 128 `/private/` pages (by URA volume, ranks 73–200), then 124
    town × flat-type pages. IndexNow already pings every URL on each frontend deploy.
- **BTO upkeep**: re-run `python scripts/fetch_bto_blocks.py` every few months for projects reaching
  MOP (then an API deploy). Seed new launches with the `seed-bto-launch` skill.
- **Open bugs**:
  - **Next to fix: condo and other non-HDB postal codes say "Postal code not found".** OneMap search
    returns 401 without a token (since late 2026). Needs a OneMap account login stored on the server (Fly
    secrets) that renews its 3-day token; the `.env` `ONEMAP_TOKEN` is unused and expired.
    `fetch_bto_blocks.py` has the same problem. HDB codes are fine (`resolveHdbPostalCode()`, own data).
  - Others: map deal-score colouring groups freehold with <75y leases (`map.js`
  `getLeaseTier(... || 0)`); `api.js` defines `getSeoMetadata` twice, so `head=1` is never sent
  (harmless, larger download); unexplained identical repeated URA resale rows (same
  street/month/area/price).
- **Proposed, not built**: more internal links in bot HTML (town pages → `/compare/` and `/private/`;
  BTO and compare pages link to little else); committed `scripts/private_project_coords.csv` cache if
  landed pins flicker between nights (the nightly geocoding is capped at 600s).
- **Deferred by choice**: splitting `server/index.js` (see `progress.md`); 404s
  for unresolved deep routes; trimming BTO sitemap URLs.
- **Ops reminder**: the GitHub Actions `FLY_API_TOKEN` (org token) expires ~**Jun 2027** — renew with
  `fly tokens create org`.

## Recent Changes (all deployed; live frontend `v=40`)

- **2026-12-24 (v=43)**: Condominium + Apartment shown as one "Condo / Apartment" type;
  district cards split new sales from resales.
- **2026-12-24 (v=42)**: street search (`/street/<name>`, 300m from the street's line). Re-run
  `node scripts/fetch-streets.js` every few months.
- **Deploy trap (seen 2026-12-24)**: a request during the Pages rollout can cache an old JS file under the new `?v=N` for
  a year (v=41 served the old `api.js`). After a frontend deploy, wait ~1 min, then compare the live `/js/*.js?v=N`
  with `public/js/`; if one differs, run `npm run deploy:frontend` again.
- **2026-12-22 (v=40)**: MRT station search (`/mrt/<station>`, 800m); MRT station data corrected from LTA;
  HDB postal codes from our own data; click an HDB price to check it; one map marker per searched block.
- **2026-12-22 (docs only)**: prompt audit fixes to `CLAUDE.md` and the `seed-bto-launch` skill;
  memory bank trimmed; `FEATURES.md` added (feature-by-feature code map with a known-bugs appendix).
- **Nov 2026, `v=39`**: room buttons grouped into 2/3/4/5+ RM everywhere; `/executive` pages retired;
  private price cards split by size group.
- **2026-11-12, `v=36`–`v=38`**: landed/generic private sales show and pin by street; generic names
  kept out of project lists; Freehold lease filter; freehold sorts as longest lease; private lease
  measured at the sale. Trade-off: typing "landed" finds nothing — use district search + type filter.
- **2026-11-06**: Nov 2026 BTO made official (7 projects); provisional slugs redirect (301) to them.
- **2026-11-04, `v=32`**: audit fixes from PRs #1–#10 (true medians, exact BTO slugs, fail-loud
  refresh, geocode proxy removed, feedback caps), town comparison, nearest-MRT labels, Fly always-on.
- **2026-10-24, `v=31`**: edge metadata cache + 503 for crawlers, after cold starts served
  `<title>undefined</title>` on deep URLs.
- **2026-10-07, `v=29`–`v=30`**: exact private slugs, one title source for SPA and bots, real 404s
  for junk routes, `/api/*` noindex header.
- **2026-09-27, `v=27`**: BTO pages show the project's own resales after MOP.
- **2026-09-26, `v=26`**: same-origin `/api/*` proxy so Googlebot can render pages.

## Decisions Worth Remembering

- BTO project → block data: housingmap.sg's paid DB (~$972, unclear licence), property portals (no
  API, ToS) and data.gov.sg (no project names) were rejected; OneMap `BUILDING` names are used.
- 14 studio-only BTO projects (Golden ___ series, Kampung Admiralty) never show resales: 30-year
  lease, no open-market resale. BTO phases launched <3y apart share the whole precinct's blocks.
- `/api/*` must stay fetchable by Googlebot's renderer: use the noindex header, not `Disallow`.
- Cloudflare AI Crawl Control is set to "Do not block" (it was 403-ing ClaudeBot/PerplexityBot).
- 999-year leaseholds stay numeric in lease filters; only freehold gets its own bucket.

## BTO Dataset

| Era | Launches | Projects | Notes |
|---|---|---|---|
| 2001–2009 | 40 | 59 | Sparsest. Often min-only prices, approximate application dates, combined-type rows; 4 projects with null coords (cancelled / never built). |
| 2010–2015 | 41 | 169 | From Apr 2010 the brochures have no price table — unit counts from Maps&Plans block tables, prices from secondary sources. |
| 2016–2020 | 19 | 99 | Mostly housingmap.sg brochures (Annex A often unrecoverable). Aug 2020 `price_max` values are estimated (flagged in its `_curation_note`). |
| 2021–2026 | 21 | 147 | Official HDB Annex A press releases. Nov 2026 official since 2026-11-06 (7,964 flats incl. 256 CCA; replaced the provisional entry). |
| **Total** | **121** | **474** | `bto_launches_info/` archives 695 source PDFs + per-project reference notes. |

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
  overwrite; `deploy:data` removes it first (this wedged the nightly 2026-07-04 → 2026-08-26).
