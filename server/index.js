require('dotenv').config();

const express = require('express');
const path = require('path');
const Database = require('better-sqlite3');
const { streetKey, streetSlug, distanceToLines, samplePoints } = require('./streets');
const { lookupPostal, Unavailable } = require('./postal');

const app = express();
const PORT = process.env.PORT || 3000;

// Serve static files (only works in local dev; public/ not included in Docker image)
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use(express.json());

// API responses are data, not pages — keep them out of search indexes. Header (not robots
// Disallow) so crawler renderers can still fetch /api/* and render the SPA.
app.use('/api/', (req, res, next) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// URA API config
const URA_ACCESS_KEY = process.env.URA_API_ACCESS_KEY || '';
let uraToken = null;
let uraTokenExpiry = 0;

// BTO launches seed data — loaded eagerly (must exist before seedBtoProjects()
// runs below, which is called during the initial DB-open try block). Display-only
// hdb_quoted_resale garnish (HDB's own published comparables) never goes into
// the DB; it's looked up in-memory by project name.
const BTO_LAUNCHES_JSON = require(path.join(__dirname, '..', 'scripts', 'bto_launches.json'));
const HDB_QUOTED_RESALE = {};
for (const launch of BTO_LAUNCHES_JSON.launches || []) {
  for (const project of launch.projects || []) {
    HDB_QUOTED_RESALE[(project.project || '').toUpperCase()] = project.hdb_quoted_resale || [];
  }
}

// BTO project → its actual HDB blocks (scripts/fetch_bto_blocks.py, from OneMap BUILDING
// names), so a post-MOP project's page can show its own resale transactions. In-memory
// like HDB_QUOTED_RESALE: a code deploy refreshes it, no DB rebuild needed.
const BTO_BLOCKS_PATH = process.env.BTO_BLOCKS_PATH || path.join(__dirname, '..', 'scripts', 'bto_project_blocks.json');
const BTO_PROJECT_BLOCKS = {};
try {
  const blocksJson = require(BTO_BLOCKS_PATH);
  for (const [project, entry] of Object.entries(blocksJson.projects || {})) {
    BTO_PROJECT_BLOCKS[project.toUpperCase()] = (entry.blocks || []).map(b => ({ block: b.block, street_name: b.street_name }));
  }
} catch (err) {
  console.warn(`⚠️  BTO block map not loaded (${BTO_BLOCKS_PATH}): ${err.message}`);
}
// Street lines for the street search (scripts/fetch-streets.js, from OpenStreetMap): key → { name, lines }.
// In-memory too: an API deploy refreshes them.
const STREETS_PATH = process.env.STREETS_PATH || path.join(__dirname, 'data', 'streets.json');
const STREET_LINES = new Map();
try {
  for (const [name, lines] of Object.entries(require(STREETS_PATH).streets)) STREET_LINES.set(streetKey(name), { name, lines });
} catch (err) {
  console.warn(`⚠️  Street lines not loaded (${STREETS_PATH}): ${err.message}`);
}
// HDB's 99-year lease starts before key collection, so a flat past its 5-year MOP
// has under ~95 years left — the gate for treating a BTO project as resellable.
const BTO_MOP_REMAINING_LEASE = 95;

// URA placeholder names that cover hundreds of unrelated streets island-wide (keep in sync with
// GENERIC_PROJECT_NAMES in download_ura_data.py and App.GENERIC_PRIVATE_PROJECTS in app.js).
// Their sales still count in area stats; they're only kept out of project lists, search and slugs.
const LANDED_PROJECT = 'LANDED HOUSING DEVELOPMENT';
const GENERIC_PRIVATE_PROJECTS = [LANDED_PROJECT, 'RESIDENTIAL APARTMENTS'];
const NOT_GENERIC_PROJECT = `project NOT IN (${GENERIC_PRIVATE_PROJECTS.map(p => `'${p}'`).join(', ')})`;
// Size group of a private unit: same cut-offs as the room buttons (ROOM_GROUPS in app.js) and
// estimateBedrooms(); landed is always '5 ROOM'. Null floor area → null (no card label).
const PRIVATE_SIZE_GROUP = `CASE
  WHEN flat_type IN ('TERRACE','SEMI-DETACHED','DETACHED','STRATA TERRACE','STRATA SEMI-DETACHED','STRATA DETACHED') THEN '5 ROOM'
  WHEN floor_area_sqm IS NULL THEN NULL
  WHEN floor_area_sqm < 65 THEN '2 ROOM'
  WHEN floor_area_sqm < 85 THEN '3 ROOM'
  WHEN floor_area_sqm < 110 THEN '4 ROOM'
  ELSE '5 ROOM' END`;

// Condominium and Apartment are one group on price cards: URA's split is a planning one and resale
// prices barely differ (~2% within a district). Keep in sync with App.displayType().
const PRIVATE_CARD_TYPE = `CASE WHEN flat_type IN ('CONDOMINIUM','APARTMENT') THEN 'CONDO / APARTMENT' ELSE flat_type END`;

// Open database
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'db', 'resale.db');
let db = null;

try {
  db = new Database(DB_PATH, { readonly: true });
  db.pragma('journal_mode = WAL');
  console.log(`✅ Connected to database: ${DB_PATH}`);
  seedHdbBlockCoords(DB_PATH);
  seedBtoProjects(DB_PATH);
} catch (err) {
  console.warn(`⚠️  Database not found at ${DB_PATH}`);
  console.warn(`   Build it off-box (Refresh Data GitHub Actions workflow, or locally: python scripts/download_data.py) and upload it to ${DB_PATH}.`);
  console.warn(`   Server will start but API endpoints will return errors until DB is ready.`);
}

function seedHdbBlockCoords(dbPath) {
  const tableExists = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='hdb_block_coords'"
  ).get();
  if (tableExists) return;

  console.log('⏳ hdb_block_coords missing — seeding from hdb_blocks.csv...');
  const csvPath = path.join(__dirname, '..', 'scripts', 'hdb_blocks.csv');
  if (!require('fs').existsSync(csvPath)) {
    console.warn('⚠️  hdb_blocks.csv not found, skipping seed');
    return;
  }

  const writable = new Database(dbPath);
  try {
    writable.exec(`
      CREATE TABLE IF NOT EXISTS hdb_block_coords (
        block       TEXT NOT NULL,
        street_name TEXT NOT NULL,
        lat         REAL NOT NULL,
        lng         REAL NOT NULL,
        postal      TEXT,
        PRIMARY KEY (block, street_name)
      )
    `);
    writable.exec('CREATE INDEX IF NOT EXISTS idx_hdb_coords_latln ON hdb_block_coords(lat, lng)');

    const lines = require('fs').readFileSync(csvPath, 'utf8').trim().split('\n');
    const insert = writable.prepare(
      'INSERT OR IGNORE INTO hdb_block_coords (block, street_name, lat, lng, postal) VALUES (?, ?, ?, ?, ?)'
    );
    const insertMany = writable.transaction((rows) => { for (const r of rows) insert.run(r); });

    const rows = lines.filter(l => l && !l.startsWith('#') && !l.startsWith('blk_no')).map(line => {
      const [blk, street, lat, lng, postal] = line.split(',');
      return [blk.trim().toUpperCase(), street.trim().toUpperCase(), parseFloat(lat), parseFloat(lng), postal.trim()];
    }).filter(r => r[2] && r[3]);

    insertMany(rows);
    console.log(`✅ Seeded ${rows.length.toLocaleString()} HDB block coordinates`);
  } finally {
    writable.close();
  }
}

function seedBtoProjects(dbPath) {
  const tableExists = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='bto_projects'"
  ).get();
  if (tableExists) return;

  console.log('⏳ bto_projects missing — seeding from bto_launches.json...');

  const writable = new Database(dbPath);
  try {
    writable.exec(`
      CREATE TABLE IF NOT EXISTS bto_projects (
        launch_id         TEXT NOT NULL,
        launch_label      TEXT,
        application_start TEXT,
        application_end   TEXT,
        project           TEXT NOT NULL,
        display_name      TEXT,
        town              TEXT NOT NULL,
        classification    TEXT,
        location_desc     TEXT,
        lat               REAL,
        lng               REAL,
        waiting_months    INTEGER,
        bto_label         TEXT,
        resale_flat_type  TEXT,
        floor_area_sqm    REAL,
        units             INTEGER,
        price_min         INTEGER,
        price_max         INTEGER
      )
    `);
    writable.exec('CREATE INDEX IF NOT EXISTS idx_bto_project ON bto_projects(project)');

    const insert = writable.prepare(`
      INSERT INTO bto_projects
        (launch_id, launch_label, application_start, application_end,
         project, display_name, town, classification, location_desc,
         lat, lng, waiting_months, bto_label, resale_flat_type,
         floor_area_sqm, units, price_min, price_max)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const insertMany = writable.transaction((rows) => { for (const r of rows) insert.run(...r); });

    const rows = [];
    for (const launch of BTO_LAUNCHES_JSON.launches || []) {
      for (const project of launch.projects || []) {
        let flats = project.flats || [];
        if (flats.length === 0) {
          flats = [{ bto_label: '', resale_flat_type: null, floor_area_sqm: null, units: null, price_min: null, price_max: null }];
        }
        for (const flat of flats) {
          rows.push([
            launch.launch_id, launch.label, launch.application_start, launch.application_end,
            project.project, project.display_name, project.town, project.classification,
            project.location_desc, project.lat ?? null, project.lng ?? null, project.waiting_months ?? null,
            flat.bto_label, flat.resale_flat_type, flat.floor_area_sqm ?? null,
            flat.units ?? null, flat.price_min ?? null, flat.price_max ?? null,
          ]);
        }
      }
    }

    insertMany(rows);
    console.log(`✅ Seeded ${rows.length.toLocaleString()} BTO project rows`);
  } finally {
    writable.close();
  }
}

// ------------------------------------------------------------
// Feedback store — SEPARATE writable DB, NOT resale.db.
// resale.db is opened read-only and is replaced wholesale on every
// data refresh (mv resale.db.new resale.db), which would wipe feedback.
// feedback.db lives on the same volume but survives those refreshes.
// ------------------------------------------------------------
const FEEDBACK_DB_PATH = process.env.FEEDBACK_DB_PATH || path.join(path.dirname(DB_PATH), 'feedback.db');
let feedbackDb = null;
try {
  feedbackDb = new Database(FEEDBACK_DB_PATH);
  feedbackDb.pragma('journal_mode = WAL');
  feedbackDb.exec(`
    CREATE TABLE IF NOT EXISTS feedback (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      message    TEXT NOT NULL,
      email      TEXT,
      route      TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  console.log(`✅ Feedback DB ready: ${FEEDBACK_DB_PATH}`);
} catch (err) {
  console.warn(`⚠️  Could not open feedback DB at ${FEEDBACK_DB_PATH}: ${err.message}`);
}

// Per-IP limit: max 5 feedback submissions per IP per hour. The key comes from the first
// X-Forwarded-For value, which the Pages proxy sets but a direct caller of the Fly host can
// forge — so FEEDBACK_DAILY_CAP below is the real bound on disk use. Entries are deleted once
// their hits age out, and only accepted submissions add hits, so the Map stays small.
const FEEDBACK_PER_IP_LIMIT = 5;
const FEEDBACK_IP_WINDOW_MS = 60 * 60 * 1000;
const feedbackRate = new Map();
function feedbackRateLimited(ip) {
  const now = Date.now();
  for (const [key, times] of feedbackRate) {
    const fresh = times.filter((t) => now - t < FEEDBACK_IP_WINDOW_MS);
    if (fresh.length) feedbackRate.set(key, fresh);
    else feedbackRate.delete(key);
  }
  const hits = feedbackRate.get(ip) || [];
  if (hits.length >= FEEDBACK_PER_IP_LIMIT) return true;
  hits.push(now);
  feedbackRate.set(ip, hits);
  return false;
}

// Global cap: at most this many feedback rows per rolling 24h, whatever the source IP.
const FEEDBACK_DAILY_CAP = 200;
function feedbackGlobalCapReached() {
  const { n } = feedbackDb
    .prepare("SELECT COUNT(*) AS n FROM feedback WHERE created_at >= datetime('now', '-1 day')")
    .get();
  return n >= FEEDBACK_DAILY_CAP;
}

// Health check (always responds, even without DB — must be before the DB middleware)
app.get('/api/status', (req, res) => {
  if (db) {
    try {
      const count = db.prepare('SELECT COUNT(*) as count FROM transactions').get().count;
      const latestMonth = db.prepare('SELECT MAX(month) as m FROM transactions').get().m;
      res.json({ status: 'ok', total_transactions: count, latest_month: latestMonth, db_path: DB_PATH });
    } catch (err) {
      res.json({ status: 'error', db_path: DB_PATH, message: err.message });
    }
  } else {
    res.json({ status: 'no_database', db_path: DB_PATH, message: 'Database missing. It is built off-box (Refresh Data GitHub Actions workflow) and uploaded to the volume, not built on this machine.' });
  }
});

// Feedback submission — writes to the separate feedback.db (registered before
// the DB-guard middleware so it works even while resale.db is missing/refreshing).
app.post('/api/feedback', (req, res) => {
  if (!feedbackDb) return res.status(503).json({ error: 'Feedback store unavailable' });

  const body = req.body || {};
  // Honeypot: a hidden field humans never see — bots fill it. Pretend success.
  if (body.website) return res.json({ ok: true });

  const message = String(body.message || '').trim();
  if (!message) return res.status(400).json({ error: 'Message is required' });
  if (message.length > 4000) return res.status(400).json({ error: 'Message too long' });

  const email = String(body.email || '').trim().slice(0, 200) || null;
  const route = String(body.route || '').trim().slice(0, 300) || null;
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 400) || null;

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';
  if (feedbackGlobalCapReached() || feedbackRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many submissions — please try again later.' });
  }

  try {
    feedbackDb
      .prepare('INSERT INTO feedback (message, email, route, user_agent) VALUES (?, ?, ?, ?)')
      .run(message, email, route, userAgent);
    res.json({ ok: true });
  } catch (err) {
    console.error('Feedback insert failed:', err.message);
    res.status(500).json({ error: 'Failed to save feedback' });
  }
});

// Middleware: reject API requests if database isn't loaded
app.use('/api/', (req, res, next) => {
  if (!db) {
    return res.status(503).json({
      error: 'Database not ready',
      message: 'Database missing. Run the Refresh Data GitHub Actions workflow (or build locally with python scripts/download_data.py and upload to the volume); the API image cannot build it.',
    });
  }
  next();
});

// ============================================================
// HELPERS
// ============================================================

function median(arr) {
  if (!arr || arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  }
  return sorted[mid];
}

function percentile(arr, p) {
  if (!arr || arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = (p / 100) * (sorted.length - 1);
  const low = Math.floor(idx);
  const high = Math.ceil(idx);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (idx - low);
}

// Great-circle distance in metres (haversine)
function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Compare avg of first N months vs avg of last N months to smooth single-month noise.
// Falls back to 1-month comparison when the window is too small.
function trendPct(arr, key, n = 3) {
  if (!arr || arr.length < 2) return 0;
  const take = Math.min(n, Math.floor(arr.length / 2));
  const early = arr.slice(0, take).reduce((s, m) => s + m[key], 0) / take;
  const late = arr.slice(-take).reduce((s, m) => s + m[key], 0) / take;
  if (!early || early === 0) return 0;
  return Math.round((late - early) / early * 1000) / 10;
}

// Whole months between two 'YYYY-MM' strings (b - a)
function monthsBetween(a, b) {
  const ya = parseInt(a.substring(0, 4)), ma = parseInt(a.substring(5, 7));
  const yb = parseInt(b.substring(0, 4)), mb = parseInt(b.substring(5, 7));
  return (yb - ya) * 12 + (mb - ma);
}

// Deal Score: linear map of deviation from fair value.
// d = (asking − fair) / fair. Fair → 50; every +1% above fair −2.5 pts.
// −20% → 100 (great deal), +20% → 0 (heavy premium).
function dealScore(d) {
  return Math.max(0, Math.min(100, Math.round(50 - 250 * d)));
}

// Storey premium factor from a { storey_range: { avg_psm, c } } bucket map.
// Returns subject/comp psm ratio only when both buckets are well-populated; else 1.
// Clamped to ±10% — buckets are lease-banded to control vintage bias, but thin
// data in some towns can still produce implausible ratios.
function computeStoreyFactor(buckets, subjectRange, compRange, minCount = 10) {
  if (!subjectRange || !compRange || subjectRange === compRange) return 1;
  const s = buckets[subjectRange];
  const c = buckets[compRange];
  if (!s || !c || s.c < minCount || c.c < minCount || !s.avg_psm || !c.avg_psm) return 1;
  return Math.max(0.9, Math.min(1.1, s.avg_psm / c.avg_psm));
}

function monthsAgoStr(months) {
  const latestMonth = db.prepare('SELECT MAX(month) as m FROM transactions').get().m;
  const y = parseInt(latestMonth.substring(0, 4));
  const m = parseInt(latestMonth.substring(5, 7));
  let ry = y;
  let rm = m - months;
  while (rm <= 0) { rm += 12; ry--; }
  return `${ry}-${String(rm).padStart(2, '0')}`;
}

/** HDB postal code → block, from our own data (OneMap needs a token). Null when we don't know the code. */
function resolveHdbPostalCode(postalCode) {
  const rows = db.prepare(`
    SELECT h.block, h.street_name, h.lat, h.lng,
           (SELECT t.town FROM transactions t
            WHERE t.block = h.block AND t.street_name = h.street_name AND t.dataset_source != 'URA_PRIVATE' LIMIT 1) AS town
    FROM hdb_block_coords h WHERE h.postal = ?
  `).all(postalCode);
  // A few codes cover two blocks: prefer one with sales. A block with none gets its town from the nearest that has.
  const row = rows.find(r => r.town) || rows[0];
  if (!row) return null;
  const town = row.town || nearestHdbTown(row.lat, row.lng);
  if (!town) return null;
  return {
    town,
    address: `${row.block} ${row.street_name} SINGAPORE ${postalCode}`,
    road: row.street_name,
    building: null,
    lat: row.lat,
    lng: row.lng,
  };
}

/** Town of the closest HDB block within 500m that has sales */
function nearestHdbTown(lat, lng) {
  const townOf = db.prepare(`
    SELECT town FROM transactions WHERE block = ? AND street_name = ? AND dataset_source != 'URA_PRIVATE' LIMIT 1
  `);
  for (const b of findNearbyHdbBlocks(lat, lng).slice(0, 25)) {
    const town = townOf.get(b.block, b.street_name)?.town;
    if (town) return town;
  }
  return null;
}

/**
 * The private project a postal code belongs to, from the building names at that address. The project must
 * also be within 1km of it, so an unrelated building that happens to share a condo's name isn't matched.
 */
function projectAtAddress({ buildings, lat, lng }) {
  for (const name of buildings) {
    const project = privateSlugMap().get(townToSlug(name));
    if (!project) continue;
    const spots = db.prepare('SELECT latitude, longitude FROM project_coords WHERE project = ? AND latitude IS NOT NULL').all(project);
    if (!spots.length || spots.some(p => haversineM(lat, lng, p.latitude, p.longitude) <= 1000)) return project;
  }
  return null;
}

// ============================================================
// API ROUTES
// ============================================================

// ============================================================
// DISTRICT ↔ TOWN MAPPINGS
// ============================================================

const TOWN_TO_DISTRICTS = {
  'ANG MO KIO': ['20'],
  'BEDOK': ['16'],
  'BISHAN': ['11', '20'],
  'BUKIT BATOK': ['23'],
  'BUKIT MERAH': ['04'],
  'BUKIT PANJANG': ['23'],
  'BUKIT TIMAH': ['10', '21'],
  'CENTRAL AREA': ['01', '02', '06', '07'],
  'CHOA CHU KANG': ['23', '24'],
  'CLEMENTI': ['05', '21'],
  'GEYLANG': ['14'],
  'HOUGANG': ['19', '28'],
  'JURONG EAST': ['22'],
  'JURONG WEST': ['22', '24'],
  'KALLANG/WHAMPOA': ['08', '12', '13'],
  'MARINE PARADE': ['15'],
  'PASIR RIS': ['17', '18'],
  'PUNGGOL': ['19', '28'],
  'QUEENSTOWN': ['03', '05'],
  'SEMBAWANG': ['27'],
  'SENGKANG': ['19', '28'],
  'SERANGOON': ['19'],
  'TAMPINES': ['18'],
  'TOA PAYOH': ['11', '12'],
  'WOODLANDS': ['25', '26'],
  'YISHUN': ['27'],
};

// Reverse mapping: district number → HDB towns
const DISTRICT_TO_TOWNS = {};
for (const [town, districts] of Object.entries(TOWN_TO_DISTRICTS)) {
  for (const d of districts) {
    if (!DISTRICT_TO_TOWNS[d]) DISTRICT_TO_TOWNS[d] = [];
    if (!DISTRICT_TO_TOWNS[d].includes(town)) DISTRICT_TO_TOWNS[d].push(town);
  }
}

// District descriptions for autocomplete
const DISTRICT_LABELS = {
  '01': 'D01 — Raffles Place, Marina',
  '02': 'D02 — Tanjong Pagar, Shenton',
  '03': 'D03 — Queenstown, Tiong Bahru',
  '04': 'D04 — Telok Blangah, Harbourfront',
  '05': 'D05 — Clementi, Dover',
  '06': 'D06 — City Hall, Clarke Quay',
  '07': 'D07 — Beach Road, Bugis',
  '08': 'D08 — Farrer Park, Little India',
  '09': 'D09 — Orchard, Cairnhill',
  '10': 'D10 — Bukit Timah, Holland',
  '11': 'D11 — Newton, Novena, Thomson',
  '12': 'D12 — Balestier, Toa Payoh',
  '13': 'D13 — Kallang, Macpherson',
  '14': 'D14 — Geylang, Sims',
  '15': 'D15 — Katong, Marine Parade, Joo Chiat',
  '16': 'D16 — Bedok, Upper East Coast',
  '17': 'D17 — Changi, Loyang',
  '18': 'D18 — Tampines, Pasir Ris',
  '19': 'D19 — Serangoon, Hougang, Punggol',
  '20': 'D20 — Ang Mo Kio, Bishan',
  '21': 'D21 — Upper Bukit Timah, Clementi Park',
  '22': 'D22 — Jurong, Boon Lay, Tuas',
  '23': 'D23 — Bukit Batok, Bukit Panjang, Choa Chu Kang',
  '24': 'D24 — Lim Chu Kang, Tengah',
  '25': 'D25 — Woodlands, Admiralty',
  '26': 'D26 — Mandai, Upper Thomson',
  '27': 'D27 — Yishun, Sembawang',
  '28': 'D28 — Seletar, Sengkang',
};

// Singapore bounding box — rejects obviously wrong coordinates before hitting Nominatim/OneMap
function isSgCoord(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) &&
    lat >= 1.1 && lat <= 1.5 && lng >= 103.5 && lng <= 104.1;
}

/**
 * GET /api/towns — List all HDB towns + district labels for autocomplete
 */
app.get('/api/towns', (req, res) => {
  try {
    const towns = db.prepare(`
      SELECT DISTINCT town FROM transactions
      WHERE dataset_source != 'URA_PRIVATE'
      ORDER BY town
    `).all().map(r => r.town);
    const districts = Object.values(DISTRICT_LABELS);
    res.json({ towns, districts });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch towns' });
  }
});

/**
 * GET /api/flat-types — List all flat types
 */
app.get('/api/flat-types', (req, res) => {
  try {
    const types = db.prepare(`
      SELECT DISTINCT flat_type FROM transactions
      WHERE flat_type != '' ORDER BY flat_type
    `).all().map(r => r.flat_type);
    res.json({ flat_types: types });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch flat types' });
  }
});

/**
 * GET /api/resolve — Resolve town name or postal code to HDB town
 */
app.get('/api/resolve', async (req, res) => {
  try {
    const { q } = req.query;
    if (!q) return res.status(400).json({ error: 'Missing query parameter q' });
    if (q.length > 200) return res.status(400).json({ error: 'Query too long' });

    const input = q.trim();
    const isPostalCode = /^\d{6}$/.test(input);

    if (isPostalCode) {
      const hdb = resolveHdbPostalCode(input);
      if (hdb) return res.json({ resolved: true, input, ...hdb });

      // Any other building (condo, landed, mall, office…): shown as a point, not as an HDB town
      let found;
      try {
        found = await lookupPostal(input);
      } catch (err) {
        if (!(err instanceof Unavailable)) throw err;
        return res.json({ resolved: false, input, unavailable: true, message: 'Address lookup is temporarily unavailable. Please try again in a few minutes.' });
      }
      if (!found) return res.json({ resolved: false, input, message: `${input} is not a Singapore postal code we can find.` });
      const { address, building, lat, lng } = found;
      // resolved:false with a message is for pages loaded before 'address' existed: they'd open it as a town
      return res.json({
        resolved: false, message: 'Please refresh the page to open this address.',
        type: 'address', input, address, building, project: projectAtAddress(found), lat, lng,
      });
    } else {
      // Town name — fuzzy match (exclude NULL towns from private records)
      const towns = db.prepare("SELECT DISTINCT town FROM transactions WHERE town IS NOT NULL AND dataset_source != 'URA_PRIVATE'").all().map(r => r.town);
      const inputUpper = input.toUpperCase();

      // Exact match
      if (towns.includes(inputUpper)) {
        return res.json({ resolved: true, input, town: inputUpper });
      }

      // BTO project exact match — must come before the town partial-match below,
      // since BTO names often CONTAIN town names ("SEMBAWANG PORTICO" must not
      // resolve as town SEMBAWANG). EXACT match only — no LIKE/partial BTO match
      // here, to avoid "SEMBAWANG" accidentally matching "SEMBAWANG PORTICO".
      // Partial BTO discovery happens via autocomplete (/api/bto/projects) instead.
      // A name used by two launches has a suffix, "THE CORIS (PHASE 2)": without it, the newest opens.
      const btoMatch = db.prepare(`
        SELECT project, display_name, town FROM bto_projects
        WHERE UPPER(project) = @name OR UPPER(SUBSTR(project, 1, LENGTH(@name) + 2)) = @name || ' ('
        ORDER BY UPPER(project) = @name DESC, launch_id DESC LIMIT 1
      `).get({ name: inputUpper });
      if (btoMatch) {
        return res.json({ resolved: true, input, type: 'bto', project: btoMatch.project, display_name: btoMatch.display_name, town: btoMatch.town });
      }

      // Partial match — input is a prefix/substring of a town name, with word-boundary check.
      // e.g. "ANG MO" → "ANG MO KIO", "KALLANG" → "KALLANG/WHAMPOA"
      // "QUEENS" must NOT match "QUEENSTOWN" (no word boundary after the match).
      // Intentionally NOT matching the reverse ("BEDOK RESIDENCES" contains "BEDOK") —
      // that causes private project names with town names in them to misroute to HDB pages.
      const matches = towns.filter(t => {
        const idx = t.indexOf(inputUpper);
        if (idx === -1) return false;
        const after = t[idx + inputUpper.length];
        return after === undefined || !/[A-Z0-9]/.test(after);
      });
      if (matches.length > 0) {
        return res.json({ resolved: true, input, town: matches[0] });
      }

      return res.json({ resolved: false, input, message: 'Town not found' });
    }
  } catch (err) {
    console.error('Error in /api/resolve:', err);
    res.status(500).json({ error: 'Failed to resolve: ' + err.message });
  }
});

// Compress street names: full words → DB abbreviations
function compressStreetName(name) {
  const compressions = {
    'STREET': 'ST', 'AVENUE': 'AVE', 'ROAD': 'RD', 'DRIVE': 'DR',
    'CRESCENT': 'CRES', 'COURT': 'CRT', 'PLACE': 'PL', 'TERRACE': 'TERR',
    'LORONG': 'LOR', 'BUKIT': 'BT', 'KAMPONG': 'KG', 'JALAN': 'JLN',
    'UPPER': 'UPP', 'LOWER': 'LOW', 'CENTRAL': 'CTRL', 'PARK': 'PK',
    'SQUARE': 'SQ', 'GARDENS': 'GDNS', 'HEIGHTS': 'HTS', 'CLOSE': 'CL',
    'NORTH': 'NTH', 'SOUTH': 'STH',
    // Note: EAST and WEST stay as-is in DB, not abbreviated
    'FARMWAY': 'FWY',
  };
  let result = ' ' + name.toUpperCase() + ' ';
  for (const [full, abbr] of Object.entries(compressions)) {
    result = result.replace(new RegExp(' ' + full + ' ', 'g'), ' ' + abbr + ' ');
  }
  return result.trim();
}

// Find matching DB street name(s) from a OneMap road name
function findDbStreets(roadName, town) {
  if (!roadName) return [];
  const road = roadName.toUpperCase().trim();
  const townUpper = town ? town.toUpperCase() : null;

  // Helper: try a pattern against the DB (with or without town filter)
  const tryMatch = (pattern) => {
    if (!pattern) return [];
    const likePattern = '%' + pattern.replace(/\s+/g, '%') + '%';
    if (townUpper) {
      return db.prepare(`
        SELECT DISTINCT street_name FROM transactions
        WHERE town = ? AND UPPER(street_name) LIKE ?
      `).all(townUpper, likePattern).map(r => r.street_name);
    } else {
      return db.prepare(`
        SELECT DISTINCT street_name FROM transactions
        WHERE UPPER(street_name) LIKE ? AND dataset_source != 'URA_PRIVATE'
        LIMIT 5
      `).all(likePattern).map(r => r.street_name);
    }
  };

  // 1. Try the road name as-is
  let matches = tryMatch(road);
  if (matches.length > 0) return matches;

  // 2. Try compressed form (STREET→ST, NORTH→NTH, BUKIT→BT, etc.)
  const compressed = compressStreetName(road);
  if (compressed !== road) {
    matches = tryMatch(compressed);
    if (matches.length > 0) return matches;
  }

  // 3. Try expanded form (ST→STREET, AVE→AVENUE, etc.)
  const expanded = expandStreetName(road);
  if (expanded !== road) {
    matches = tryMatch(expanded);
    if (matches.length > 0) return matches;
  }

  // 4. Keyword fallback — extract meaningful words, strip road type words
  const stopWords = ['STREET', 'ST', 'AVENUE', 'AVE', 'ROAD', 'RD', 'DRIVE', 'DR',
    'CRESCENT', 'CRES', 'COURT', 'CRT', 'PLACE', 'PL', 'TERRACE', 'TERR',
    'JALAN', 'JLN', 'LORONG', 'LOR', 'BUKIT', 'BT', 'UPPER', 'UPP', 'LOWER',
    'CENTRAL', 'CTRL', 'PARK', 'PK', 'GARDENS', 'GDNS', 'CLOSE', 'CL',
    'NORTH', 'NTH', 'SOUTH', 'STH', 'EAST', 'EST', 'WEST', 'WST',
    'HEIGHTS', 'HTS', 'SQUARE', 'SQ', 'KAMPONG', 'KG', 'THE', 'OF'];
  const keywords = road.split(/\s+/).filter(w => w.length > 2 && !stopWords.includes(w));

  for (const kw of keywords) {
    matches = tryMatch(kw);
    if (matches.length > 0) return matches;
  }

  return [];
}

/**
 * Return distinct (block, street_name, lat, lng, postal, dist_m) rows from
 * hdb_block_coords within radiusM metres of the given point, nearest first.
 * Bounding box is only the index-friendly pre-filter; exact haversine distance
 * decides inclusion (a box alone admits corner blocks up to ~1.41 × radiusM).
 */
function findNearbyHdbBlocks(lat, lng, radiusM = 500) {
  // 1 degree lat ≈ 111 000 m; 1 degree lng ≈ 111 000 * cos(lat_rad) m
  const dLat = radiusM / 111000;
  const dLng = radiusM / (111000 * Math.cos(lat * Math.PI / 180));
  const candidates = db.prepare(`
    SELECT block, street_name, lat, lng, postal
    FROM hdb_block_coords
    WHERE lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?
  `).all(lat - dLat, lat + dLat, lng - dLng, lng + dLng);
  return candidates
    .map(b => ({ ...b, dist_m: Math.round(haversineM(lat, lng, b.lat, b.lng)) }))
    .filter(b => b.dist_m <= radiusM)
    .sort((a, b) => a.dist_m - b.dist_m);
}


// Straight-line radius for searches centred on a point (MRT stations)
const AREA_RADIUS_M = 800;
// Restricts a transactions query to rowids passed as one JSON array parameter
const ROWID_CLAUSE = 'rowid IN (SELECT value FROM json_each(?))';

/** JSON array of rowids for every HDB transaction in the given blocks (one scan, reused by each query) */
function hdbRowidsForBlocks(blocks) {
  const streets = [...new Set(blocks.map(b => b.street_name))];
  const keys = blocks.map(b => `${b.block}|${b.street_name}`);
  return JSON.stringify(db.prepare(`
    SELECT rowid AS id FROM transactions
    WHERE dataset_source != 'URA_PRIVATE'
      AND street_name IN (SELECT value FROM json_each(?))
      AND (block || '|' || street_name) IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(streets), JSON.stringify(keys)).map(r => r.id));
}

/** Private projects (one row per project × street) within AREA_RADIUS_M of a point */
function findNearbyPrivateProjects(lat, lng) {
  const d = AREA_RADIUS_M / 110000; // degrees; prefilter only, haversine decides
  return db.prepare(`
    SELECT project, street_name, latitude, longitude FROM project_coords
    WHERE latitude BETWEEN ? AND ? AND longitude BETWEEN ? AND ?
  `).all(lat - d, lat + d, lng - d, lng + d)
    .filter(p => haversineM(lat, lng, p.latitude, p.longitude) <= AREA_RADIUS_M);
}

// Street search: distance to the nearest point of the street's line, not to its middle
const STREET_RADIUS_M = 300;

/** Our own addresses and every searchable street, built on first use (the DB only changes with a restart) */
let streetIndexCache = null;
function streetIndex() {
  if (streetIndexCache) return streetIndexCache;
  const blocks = db.prepare('SELECT block, street_name, lat, lng FROM hdb_block_coords').all();
  const projects = db.prepare('SELECT project, street_name, latitude, longitude FROM project_coords WHERE latitude IS NOT NULL AND longitude IS NOT NULL').all();
  const streets = new Map(STREET_LINES);
  const addPoint = (row, lat, lng) => {
    row.key = streetKey(row.street_name);
    if (!row.key || STREET_LINES.has(row.key)) return;
    // No line for this street: measure from its own addresses instead
    if (!streets.has(row.key)) streets.set(row.key, { name: titleCase(row.key), lines: [], noLine: true });
    streets.get(row.key).lines.push([[lat, lng]]);
  };
  for (const b of blocks) addPoint(b, b.lat, b.lng);
  for (const p of projects) addPoint(p, p.latitude, p.longitude);
  return (streetIndexCache = { blocks, projects, streets });
}

/**
 * Everything within STREET_RADIUS_M of a street (any spelling or slug), or null for an unknown street.
 * Addresses on the street itself always count. An unnamed landed sale has no house number, only its
 * street, so it counts when at least half of that street is in range.
 */
function findNearStreet(name) {
  const { blocks, projects, streets } = streetIndex();
  const key = streetKey(name);
  const street = streets.get(key);
  if (!street) return null;
  const distance = distanceToLines(street.lines, STREET_RADIUS_M);
  const near = (lat, lng) => distance(lat, lng) <= STREET_RADIUS_M;
  return {
    street: { name: street.name, slug: streetSlug(key), lines: street.noLine ? [] : street.lines },
    blocks: blocks.filter(b => b.key === key || near(b.lat, b.lng)),
    projects: projects.filter(p => {
      if (p.key === key) return true;
      if (p.project !== LANDED_PROJECT) return near(p.latitude, p.longitude);
      const points = samplePoints(streets.get(p.key)?.lines ?? [[[p.latitude, p.longitude]]]);
      return points.filter(([lat, lng]) => near(lat, lng)).length >= points.length / 2;
    }),
  };
}

/** GET /api/streets?q= — street name suggestions; `exact` marks the street the query names in full */
app.get('/api/streets', (req, res) => {
  try {
    const { q, limit } = req.query;
    if (typeof q !== 'string' || q.trim().length < 3) return res.json({ streets: [] });
    if (q.length > 200) return res.status(400).json({ error: 'Query too long' });
    const key = streetKey(q);
    if (!key) return res.json({ streets: [] });
    const rank = k => (k === key ? 0 : k.startsWith(key) ? 1 : k.includes(` ${key}`) ? 2 : 3);
    const streets = [...streetIndex().streets]
      .map(([k, s]) => ({ k, name: s.name, rank: rank(k) }))
      .filter(s => s.rank < 3)
      .sort((a, b) => a.rank - b.rank || a.k.localeCompare(b.k, 'en', { numeric: true }))
      .slice(0, Math.min(Math.max(parseInt(limit) || 4, 1), 20))
      .map(s => ({ name: s.name, slug: streetSlug(s.k), exact: s.rank === 0 }));
    res.json({ streets });
  } catch (err) {
    console.error('Error in /api/streets:', err);
    res.status(500).json({ error: 'Failed to search streets' });
  }
});

/**
 * GET /api/area-overview — Main endpoint for area market overview
 * ?town=            whole town; add lat/lng (500m) or street to narrow it
 * ?lat=&lng=        no town: every HDB sale within AREA_RADIUS_M, across town boundaries
 * ?near_street=     every HDB sale within STREET_RADIUS_M of a street (name or slug)
 */
app.get('/api/area-overview', (req, res) => {
  try {
    const { town, flat_type, street, lat, lng, near_street } = req.query;
    if (near_street && (typeof near_street !== 'string' || near_street.length > 200)) return res.status(400).json({ error: 'Invalid near_street' });
    const nearStreet = !town && near_street ? findNearStreet(near_street) : null;
    if (!town && near_street && !nearStreet) return res.status(404).json({ error: 'Street not found' });
    const isArea = !town && (!!nearStreet || (!!lat && !!lng));
    if (!town && !isArea) return res.status(400).json({ error: 'Missing town parameter' });
    if (isArea && !nearStreet && !isSgCoord(parseFloat(lat), parseFloat(lng))) {
      return res.status(400).json({ error: 'Invalid coordinates — must be within Singapore' });
    }
    if (town && town.length > 100) return res.status(400).json({ error: 'town parameter too long' });
    if (street && street.length > 200) return res.status(400).json({ error: 'street parameter too long' });

    const townUpper = isArea ? null : town.toUpperCase();
    let scopeClause = 'town = ?';
    let scopeParam = townUpper;
    // Prices and the sales list; the trend and the most popular type always use the whole scope
    let salesClause = null;
    let salesParam = null;
    const flatTypeList = (flat_type && flat_type !== 'ALL')
      ? flat_type.toUpperCase().split(',').map(t => t.trim()).filter(Boolean)
      : [];
    const addFlatClause = (query, params) => {
      if (flatTypeList.length === 1) {
        query += ' AND flat_type = ?'; params.push(flatTypeList[0]);
      } else if (flatTypeList.length > 1) {
        query += ` AND flat_type IN (${flatTypeList.map(() => '?').join(',')})`; params.push(...flatTypeList);
      }
      return query;
    };

    // Build block filter — distance-based (lat/lng) or single-street fallback
    let streetClause = '';
    let streetParams = [];
    let streetNames = [];  // for response metadata only
    let coordByKey = null; // block|street → { lat, lng } for marker coords (distance path)

    if (isArea) {
      const blocks = nearStreet ? nearStreet.blocks : findNearbyHdbBlocks(parseFloat(lat), parseFloat(lng), AREA_RADIUS_M);
      scopeClause = ROWID_CLAUSE;
      scopeParam = hdbRowidsForBlocks(blocks); // no blocks → '[]' → no rows, never a whole town
      if (scopeParam !== '[]') streetNames = [...new Set(blocks.map(b => b.street_name))];
      coordByKey = {};
      for (const b of blocks) coordByKey[`${b.block}|${b.street_name}`] = { lat: b.lat, lng: b.lng };
    } else if (lat && lng) {
      const latF = parseFloat(lat);
      const lngF = parseFloat(lng);
      if (isSgCoord(latF, lngF)) {
        const blocks = findNearbyHdbBlocks(latF, lngF);
        if (blocks.length > 0) {
          // Exactly these blocks, in whichever town they are
          salesClause = ROWID_CLAUSE;
          salesParam = hdbRowidsForBlocks(blocks);
          streetNames = [...new Set(blocks.map(b => b.street_name))];
          coordByKey = {};
          for (const b of blocks) coordByKey[`${b.block}|${b.street_name}`] = { lat: b.lat, lng: b.lng };
          console.log(`[area-overview] distance filter: ${blocks.length} blocks across ${streetNames.length} streets near (${latF},${lngF})`);
        }
      }
    }

    // Fallback to single street name if no lat/lng or hdb_block_coords returned nothing
    if (!isArea && !salesClause && street) {
      const matched = findDbStreets(street, townUpper);
      if (matched.length > 0) {
        streetClause = ` AND street_name IN (${matched.map(() => '?').join(',')})`;
        streetParams = matched;
        streetNames = matched;
        console.log(`[area-overview] street fallback: "${street}" → ${matched.length} streets`);
      }
    }

    const nearBlocks = isArea || !!salesClause;
    salesClause ??= scopeClause;
    salesParam ??= scopeParam;

    const latestMonth = db.prepare('SELECT MAX(month) as m FROM transactions').get().m;

    // 1+2. Median prices by flat type + town summary (last 12 months) — apply street + flat_type
    // filter. One query for the raw rows; true medians are computed in JS (SQLite has no MEDIAN).
    const monthsAgo12 = monthsAgoStr(12);
    let summaryRowsQuery = `
      SELECT flat_type, resale_price, price_per_sqm
      FROM transactions
      WHERE ${salesClause} AND resale_price IS NOT NULL AND month >= ?
    `;
    const summaryRowsParams = [salesParam, monthsAgo12];
    summaryRowsQuery = addFlatClause(summaryRowsQuery, summaryRowsParams);
    if (streetClause) { summaryRowsQuery += streetClause; summaryRowsParams.push(...streetParams); }
    const summaryRows = db.prepare(summaryRowsQuery).all(...summaryRowsParams);

    const summarize = (rows) => {
      const prices = rows.map(r => r.resale_price);
      const psms = rows.map(r => r.price_per_sqm).filter(v => v != null);
      return {
        count: rows.length,
        median_price: median(prices),
        median_psm: psms.length ? Math.round(median(psms)) : null,
      };
    };

    const rowsByType = new Map();
    for (const r of summaryRows) {
      if (!rowsByType.has(r.flat_type)) rowsByType.set(r.flat_type, []);
      rowsByType.get(r.flat_type).push(r);
    }
    const pricesByType = [...rowsByType.entries()]
      .map(([flat_type, rows]) => ({ flat_type, ...summarize(rows) }))
      .sort((a, b) => a.median_price - b.median_price);

    let townSummary = null;
    if (summaryRows.length > 0) {
      const { count, median_price, median_psm } = summarize(summaryRows);
      let minPrice = Infinity, maxPrice = -Infinity;
      for (const r of summaryRows) {
        if (r.resale_price < minPrice) minPrice = r.resale_price;
        if (r.resale_price > maxPrice) maxPrice = r.resale_price;
      }
      townSummary = {
        total_transactions: count,
        median_price,
        median_psm,
        min_price: minPrice,
        max_price: maxPrice,
      };
    }

    // Most popular type
    const popularType = db.prepare(`
      SELECT flat_type, COUNT(*) as c
      FROM transactions
      WHERE ${scopeClause} AND month >= ?
      GROUP BY flat_type ORDER BY c DESC LIMIT 1
    `).get(scopeParam, monthsAgo12);

    // 3. Price percentiles — apply street + flat_type filter
    let priceQuery = `
      SELECT resale_price FROM transactions
      WHERE ${salesClause} AND resale_price IS NOT NULL AND month >= ?
    `;
    const priceParams = [salesParam, monthsAgo12];
    priceQuery = addFlatClause(priceQuery, priceParams);
    if (streetClause) { priceQuery += streetClause; priceParams.push(...streetParams); }
    priceQuery += ' ORDER BY resale_price ASC LIMIT 10000';
    const allPrices = db.prepare(priceQuery).all(...priceParams).map(r => r.resale_price);

    const pricePercentiles = {
      p10: percentile(allPrices, 10),
      p25: percentile(allPrices, 25),
      p50: percentile(allPrices, 50),
      p75: percentile(allPrices, 75),
      p90: percentile(allPrices, 90),
    };

    // 4. Price trend (last 60 months)
    const monthsAgo60 = monthsAgoStr(60);
    let trendQuery = `
      SELECT
        month,
        COUNT(*) as count,
        ROUND(AVG(resale_price)) as median_price,
        ROUND(AVG(price_per_sqm), 0) as avg_psm,
        MIN(resale_price) as min_price,
        MAX(resale_price) as max_price
      FROM transactions
      WHERE ${scopeClause} AND resale_price IS NOT NULL AND month >= ?
    `;
    const trendParams = [scopeParam, monthsAgo60];
    trendQuery = addFlatClause(trendQuery, trendParams);
    trendQuery += ' GROUP BY month ORDER BY month ASC';
    const trendData = db.prepare(trendQuery).all(...trendParams);

    // Private property trend for related districts (dual-line chart). Empty for a point search:
    // its private figures come from /api/private/district-overview?lat=&lng=
    const relatedDistricts = TOWN_TO_DISTRICTS[townUpper] || [];
    let privateTrendData = [];
    if (relatedDistricts.length > 0) {
      const distPlaceholders = relatedDistricts.map(() => '?').join(',');
      privateTrendData = db.prepare(`
        SELECT month, COUNT(*) as count, ROUND(AVG(price_per_sqm), 0) as avg_psm
        FROM transactions
        WHERE dataset_source = 'URA_PRIVATE'
          AND district IN (${distPlaceholders})
          AND resale_price IS NOT NULL AND month >= ?
        GROUP BY month ORDER BY month ASC
      `).all(...relatedDistricts, monthsAgo60);
    }

    // Calculate trend direction — compare 3-month rolling avg at start vs end of each window
    let priceTrend = { '6m_change': 0, '1y_change': 0, '3y_change': 0, '5y_change': 0, direction: 'stable' };
    if (trendData.length >= 2) {
      const monthsAgo6 = monthsAgoStr(6);
      const monthsAgo12m = monthsAgoStr(12);
      const monthsAgo36 = monthsAgoStr(36);

      const recent6m = trendData.filter(m => m.month >= monthsAgo6);
      const recent12m = trendData.filter(m => m.month >= monthsAgo12m);
      const recent36m = trendData.filter(m => m.month >= monthsAgo36);

      priceTrend['6m_change'] = trendPct(recent6m, 'avg_psm');
      priceTrend['1y_change'] = trendPct(recent12m, 'avg_psm');
      priceTrend['3y_change'] = trendPct(recent36m, 'avg_psm');
      priceTrend['5y_change'] = trendPct(trendData, 'avg_psm');

      if (priceTrend['1y_change'] > 2) priceTrend.direction = 'rising';
      else if (priceTrend['1y_change'] < -2) priceTrend.direction = 'falling';
      else priceTrend.direction = 'stable';
    }

    // 5. Price distribution
    const minPrice = allPrices.length > 0 ? allPrices[0] : 0;
    const maxPrice = allPrices.length > 0 ? allPrices[allPrices.length - 1] : 0;
    const binCount = 20;
    const binWidth = Math.max(10000, Math.ceil((maxPrice - minPrice) / binCount / 10000) * 10000);
    const bins = [];
    const counts = [];
    for (let i = 0; i <= binCount; i++) {
      const binStart = Math.floor(minPrice / binWidth) * binWidth + i * binWidth;
      bins.push(binStart);
      const count = allPrices.filter(p => p >= binStart && p < binStart + binWidth).length;
      counts.push(count);
    }

    // 6. Recent transactions — apply street + flat_type filter
    let recentTransactions;
    if (streetClause || nearBlocks) {
      // Block-filtered search: latest 3 per block so EVERY block in the radius
      // gets a map marker — plain "newest 200" lets busy blocks crowd out quiet ones.
      let innerQuery = `
        SELECT month, town, flat_type, block, street_name, storey_range,
               floor_area_sqm, flat_model, remaining_lease_years, resale_price, price_per_sqm,
               ROW_NUMBER() OVER (
                 PARTITION BY block, street_name
                 ORDER BY month DESC, resale_price DESC
               ) AS rn
        FROM transactions
        WHERE ${salesClause} AND resale_price IS NOT NULL
      `;
      const txParams = [salesParam];
      innerQuery = addFlatClause(innerQuery, txParams);
      innerQuery += streetClause;
      txParams.push(...streetParams);
      recentTransactions = db.prepare(`
        SELECT month, town, flat_type, block, street_name, storey_range,
               floor_area_sqm, flat_model, remaining_lease_years, resale_price, price_per_sqm
        FROM (${innerQuery})
        WHERE rn <= 3
        ORDER BY month DESC, resale_price DESC
        LIMIT ${isArea ? 1500 : 400}
      `).all(...txParams);
    } else {
      let txQuery = `
        SELECT month, town, flat_type, block, street_name, storey_range,
               floor_area_sqm, flat_model, remaining_lease_years, resale_price, price_per_sqm
        FROM transactions
        WHERE town = ? AND resale_price IS NOT NULL
      `;
      const txParams = [townUpper];
      txQuery = addFlatClause(txQuery, txParams);
      txQuery += ' ORDER BY month DESC, resale_price DESC LIMIT 200';
      recentTransactions = db.prepare(txQuery).all(...txParams);
    }

    // Attach lat/lng so the client can place markers without geocoding.
    // Distance path already has coords from findNearbyHdbBlocks; other paths
    // look up the returned blocks in hdb_block_coords (misses stay null and
    // fall back to client-side geocoding).
    if (!coordByKey) {
      const keys = [...new Set(recentTransactions.map(t => `${t.block}|${t.street_name}`))];
      coordByKey = {};
      if (keys.length > 0) {
        const rows = db.prepare(`
          SELECT block, street_name, lat, lng FROM hdb_block_coords
          WHERE (block || '|' || street_name) IN (${keys.map(() => '?').join(',')})
        `).all(...keys);
        for (const b of rows) coordByKey[`${b.block}|${b.street_name}`] = { lat: b.lat, lng: b.lng };
      }
    }
    for (const tx of recentTransactions) {
      const c = coordByKey[`${tx.block}|${tx.street_name}`];
      tx.lat = c?.lat ?? null;
      tx.lng = c?.lng ?? null;
    }

    res.json({
      town: townUpper,
      ...(nearStreet ? { radius_m: STREET_RADIUS_M, near_street: nearStreet.street } : isArea ? { radius_m: AREA_RADIUS_M } : {}),
      flat_type: flatTypeList.length > 0 ? flatTypeList.join(',') : 'ALL',
      street_filtered: streetNames.length > 0,
      street_names: streetNames,
      data_as_of: latestMonth,
      prices_by_type: pricesByType,
      private_trend_data: privateTrendData,
      town_summary: {
        median_price: townSummary?.median_price || 0,
        median_psm: townSummary?.median_psm || 0,
        min_price: townSummary?.min_price || 0,
        max_price: townSummary?.max_price || 0,
        total_transactions_12m: townSummary?.total_transactions || 0,
        most_popular_type: popularType?.flat_type || null,
      },
      price_percentiles: pricePercentiles,
      price_trend: priceTrend,
      trend_data: trendData,
      distribution: { bins, counts },
      recent_transactions: recentTransactions,
    });
  } catch (err) {
    console.error('Error in /api/area-overview:', err);
    res.status(500).json({ error: 'Failed to get overview: ' + err.message });
  }
});

// Expand HDB street abbreviations (ST → STREET, BT → BUKIT) — used by findDbStreets()
const streetAbbrevs = {
  ' ST ': ' STREET ', ' AVE ': ' AVENUE ', ' RD ': ' ROAD ',
  ' DR ': ' DRIVE ', ' CRES ': ' CRESCENT ', ' CRT ': ' COURT ',
  ' PL ': ' PLACE ', ' TERR ': ' TERRACE ', ' LOR ': ' LORONG ',
  ' BT ': ' BUKIT ', ' KG ': ' KAMPONG ', ' JLN ': ' JALAN ',
  ' UPP ': ' UPPER ', ' CTRL ': ' CENTRAL ', ' PK ': ' PARK ',
  ' SQ ': ' SQUARE ', ' GDNS ': ' GARDENS ', ' HTS ': ' HEIGHTS ',
  ' CL ': ' CLOSE ', ' WALK ': ' WALK ', ' LINK ': ' LINK ',
  ' RISE ': ' RISE ', ' VIEW ': ' VIEW ', ' WAY ': ' WAY ',
  ' LANE ': ' LANE ', ' LOOP ': ' LOOP ', ' WALK ': ' WALK ',
};
function expandStreetName(name) {
  let expanded = ' ' + name + ' ';
  for (const [abbr, full] of Object.entries(streetAbbrevs)) {
    expanded = expanded.replace(new RegExp(abbr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), full);
  }
  return expanded.trim();
}

/**
 * GET /api/private/projects — Search private property projects by name
 */
app.get('/api/private/projects', (req, res) => {
  try {
    const { q, limit } = req.query;
    const limitVal = Math.min(parseInt(limit) || 20, 50);

    if (!q || q.trim().length < 2) {
      return res.json({ projects: [] });
    }
    if (q.length > 200) return res.status(400).json({ error: 'Query too long' });

    const searchPattern = `%${q.toUpperCase().trim()}%`;

    const projects = db.prepare(`
      SELECT
        project,
        street_name,
        district,
        market_segment,
        flat_type as property_type,
        COUNT(*) as transaction_count,
        ROUND(AVG(resale_price)) as avg_price,
        ROUND(AVG(price_per_sqm)) as avg_psm,
        ROUND(AVG(floor_area_sqm), 1) as avg_area,
        MIN(month) as earliest_transaction,
        MAX(month) as latest_transaction
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE'
        AND UPPER(project) LIKE ? AND ${NOT_GENERIC_PROJECT}
      GROUP BY project, district
      ORDER BY transaction_count DESC
      LIMIT ?
    `).all(searchPattern, limitVal);

    for (const p of projects) p.street_name = projectStreets(p.project, { district: p.district })[0].street_name;
    res.json({ projects });
  } catch (err) {
    console.error('Error in /api/private/projects:', err);
    res.status(500).json({ error: 'Failed to search projects: ' + err.message });
  }
});

/**
 * GET /api/private/project-overview — Detailed stats for a private property project
 */
app.get('/api/private/project-overview', (req, res) => {
  try {
    const { property_type, slug } = req.query;
    if (slug && slug.length > 200) return res.status(400).json({ error: 'slug parameter too long' });
    // `slug` lets /private/<slug> deep links resolve the exact project (names like "D'LEEDON"
    // or "LIV @ MB" can't be recovered from the slug by a text search).
    const project = req.query.project || (slug ? slugToProject(slug) : null);
    if (!project) {
      if (slug) return res.json({ found: false });
      return res.status(400).json({ error: 'Missing project parameter' });
    }
    if (project.length > 200) return res.status(400).json({ error: 'project parameter too long' });

    const monthsAgo12 = monthsAgoStr(12);
    const monthsAgo60 = monthsAgoStr(60);

    // Build property type filter — use parameterized placeholder to avoid SQL injection
    const propTypeFilter = property_type ? ' AND flat_type = ?' : '';
    const propTypeParam = property_type ? [property_type.toUpperCase()] : [];

    // Project info
    const projectInfo = db.prepare(`
      SELECT
        project,
        street_name,
        district,
        market_segment,
        flat_model as tenure,
        COUNT(*) as total_transactions,
        ROUND(AVG(resale_price)) as avg_price,
        ROUND(AVG(price_per_sqm)) as avg_psm,
        ROUND(AVG(floor_area_sqm), 1) as avg_area,
        MIN(month) as earliest,
        MAX(month) as latest
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND project = ? ${propTypeFilter}
      GROUP BY project
    `).get(project, ...propTypeParam);

    if (!projectInfo) {
      return res.json({ found: false, project });
    }

    const streets = projectStreets(project, { flat_type: propTypeParam[0] });
    const { street_name, district, market_segment } = streets[0];
    Object.assign(projectInfo, { street_name, district, market_segment });
    const projectCoords = streets.find(s => s.latitude != null && s.longitude != null)
      // saved under a street name that none of these sales use
      || db.prepare('SELECT latitude, longitude FROM project_coords WHERE project = ? AND latitude IS NOT NULL').get(project);

    // Prices by property type (last 12 months)
    const pricesByType = db.prepare(`
      SELECT
        flat_type as property_type,
        ${PRIVATE_SIZE_GROUP} as size_group,
        COUNT(*) as count,
        ROUND(AVG(resale_price)) as avg_price,
        ROUND(AVG(price_per_sqm)) as avg_psm,
        ROUND(AVG(floor_area_sqm), 1) as avg_area
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND project = ? AND month >= ? ${propTypeFilter}
      GROUP BY flat_type, size_group
      ORDER BY avg_price
    `).all(project, monthsAgo12, ...propTypeParam);

    // Price trend (last 60 months)
    const trendData = db.prepare(`
      SELECT
        month,
        COUNT(*) as count,
        ROUND(AVG(resale_price)) as avg_price,
        ROUND(AVG(price_per_sqm), 0) as avg_psm
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND project = ? AND month >= ? ${propTypeFilter}
      GROUP BY month ORDER BY month ASC
    `).all(project, monthsAgo60, ...propTypeParam);

    // Calculate trend
    let priceTrend = { '6m_change': 0, '1y_change': 0, '3y_change': 0, '5y_change': 0, direction: 'stable' };
    if (trendData.length >= 2) {
      const monthsAgo6 = monthsAgoStr(6);
      const monthsAgo12m = monthsAgoStr(12);
      const monthsAgo36 = monthsAgoStr(36);

      const recent6m = trendData.filter(m => m.month >= monthsAgo6);
      const recent12m = trendData.filter(m => m.month >= monthsAgo12m);
      const recent36m = trendData.filter(m => m.month >= monthsAgo36);

      priceTrend['6m_change'] = trendPct(recent6m, 'avg_psm');
      priceTrend['1y_change'] = trendPct(recent12m, 'avg_psm');
      priceTrend['3y_change'] = trendPct(recent36m, 'avg_psm');
      // Not every project sells each year: a 5-year change needs a sale from the first of them and one from the last
      if (trendData[0].month < monthsAgoStr(48) && recent12m.length) priceTrend['5y_change'] = trendPct(trendData, 'avg_psm');

      if (priceTrend['1y_change'] > 2) priceTrend.direction = 'rising';
      else if (priceTrend['1y_change'] < -2) priceTrend.direction = 'falling';
    }

    // Recent transactions
    const recentTransactions = db.prepare(`
      SELECT
        month, street_name, flat_type as property_type, floor_area_sqm, resale_price,
        price_per_sqm, flat_model as tenure, remaining_lease_years, storey_range, type_of_sale, type_of_area
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND project = ? ${propTypeFilter}
      ORDER BY month DESC, resale_price DESC LIMIT 50
    `).all(project, ...propTypeParam);
    for (const tx of recentTransactions) {
      const spot = streets.find(s => s.street_name === tx.street_name);
      if (spot?.latitude != null) Object.assign(tx, { lat: spot.latitude, lng: spot.longitude });
    }

    // Price distribution (last 12 months)
    const allPrices = db.prepare(`
      SELECT resale_price FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND project = ? AND month >= ? ${propTypeFilter}
      ORDER BY resale_price ASC LIMIT 5000
    `).all(project, monthsAgo12, ...propTypeParam).map(r => r.resale_price);

    const pricePercentiles = {
      p10: percentile(allPrices, 10),
      p25: percentile(allPrices, 25),
      p50: percentile(allPrices, 50),
      p75: percentile(allPrices, 75),
      p90: percentile(allPrices, 90),
    };

    const minPrice = allPrices.length > 0 ? allPrices[0] : 0;
    const maxPrice = allPrices.length > 0 ? allPrices[allPrices.length - 1] : 0;
    const binCount = 20;
    const binWidth = Math.max(50000, Math.ceil((maxPrice - minPrice) / binCount / 50000) * 50000);
    const bins = [];
    const counts = [];
    for (let i = 0; i <= binCount; i++) {
      const binStart = Math.floor(minPrice / binWidth) * binWidth + i * binWidth;
      bins.push(binStart);
      const count = allPrices.filter(p => p >= binStart && p < binStart + binWidth).length;
      counts.push(count);
    }

    // District summary for comparison
    const districtSummary = db.prepare(`
      SELECT
        COUNT(*) as total_transactions,
        ROUND(AVG(price_per_sqm)) as avg_district_psm
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND district = ? AND month >= ?
    `).get(projectInfo.district, monthsAgo12);

    const is_private = true;

    res.json({
      found: true,
      is_private,
      project: projectInfo,
      coordinates: projectCoords ? { lat: projectCoords.latitude, lng: projectCoords.longitude } : null,
      street_positions: streets.filter(s => s.latitude != null).map(s => ({ lat: s.latitude, lng: s.longitude })),
      prices_by_type: pricesByType,
      price_trend: priceTrend,
      trend_data: trendData,
      recent_transactions: recentTransactions,
      price_percentiles: pricePercentiles,
      distribution: { bins, counts },
      district_summary: districtSummary,
    });
  } catch (err) {
    console.error('Error in /api/private/project-overview:', err);
    res.status(500).json({ error: 'Failed to get project overview: ' + err.message });
  }
});

/**
 * GET /api/private/district-summary — Aggregate private property stats for districts
 * Used by HDB town pages to show "Private Properties in This Area"
 * Query: ?districts=16,17 (comma-separated district codes)
 */
app.get('/api/private/district-summary', (req, res) => {
  try {
    const { districts } = req.query;
    if (!districts) return res.json({ found: false });

    const districtList = districts.split(',').map(d => d.trim()).filter(d => d.length > 0).slice(0, 30);
    if (districtList.length === 0) return res.json({ found: false });

    const placeholders = districtList.map(() => '?').join(',');
    const monthsAgo12 = monthsAgoStr(12);

    // Aggregate stats for last 12 months
    const summary = db.prepare(`
      SELECT
        COUNT(*) as total_transactions,
        ROUND(AVG(resale_price)) as avg_price,
        ROUND(AVG(price_per_sqm), 0) as avg_psm,
        MIN(resale_price) as min_price,
        MAX(resale_price) as max_price
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE'
        AND district IN (${placeholders})
        AND resale_price IS NOT NULL
        AND month >= ?
    `).get(...districtList, monthsAgo12);

    if (!summary || summary.total_transactions === 0) {
      return res.json({ found: false });
    }

    // Top projects by transaction count (last 12 months)
    const topProjects = db.prepare(`
      SELECT
        project,
        street_name,
        district,
        market_segment,
        COUNT(*) as tx_count,
        ROUND(AVG(resale_price)) as avg_price,
        ROUND(AVG(price_per_sqm)) as avg_psm
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE'
        AND district IN (${placeholders})
        AND resale_price IS NOT NULL
        AND month >= ?
        AND ${NOT_GENERIC_PROJECT}
      GROUP BY project
      ORDER BY tx_count DESC
      LIMIT 10
    `).all(...districtList, monthsAgo12);

    // Prices by property type
    const pricesByType = db.prepare(`
      SELECT
        flat_type as property_type,
        ${PRIVATE_SIZE_GROUP} as size_group,
        COUNT(*) as count,
        ROUND(AVG(resale_price)) as avg_price,
        ROUND(AVG(price_per_sqm)) as avg_psm,
        ROUND(AVG(floor_area_sqm), 1) as avg_area
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE'
        AND district IN (${placeholders})
        AND resale_price IS NOT NULL
        AND month >= ?
      GROUP BY flat_type, size_group
      ORDER BY avg_price
    `).all(...districtList, monthsAgo12);

    // Recent private transactions (last 12 months, limited)
    const recentPrivateTx = db.prepare(`
      SELECT
        month, project, street_name, flat_type as property_type, floor_area_sqm,
        resale_price, price_per_sqm, flat_model as tenure,
        remaining_lease_years, storey_range, district, market_segment
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE'
        AND district IN (${placeholders})
        AND resale_price IS NOT NULL
        AND month >= ?
      ORDER BY month DESC, resale_price DESC
      LIMIT 50
    `).all(...districtList, monthsAgo12);

    // Get project coordinates for map
    const projectCoords = db.prepare(`
      SELECT project, street_name, latitude, longitude
      FROM project_coords
      WHERE district IN (${placeholders})
    `).all(...districtList);

    res.json({
      found: true,
      districts: districtList,
      summary: {
        total_transactions: summary.total_transactions,
        avg_price: summary.avg_price,
        avg_psm: summary.avg_psm,
        min_price: summary.min_price,
        max_price: summary.max_price,
      },
      top_projects: topProjects,
      prices_by_type: pricesByType,
      recent_transactions: recentPrivateTx,
      project_coords: projectCoords.filter(p => p.latitude && p.longitude),
    });
  } catch (err) {
    console.error('Error in /api/private/district-summary:', err);
    res.status(500).json({ error: 'Failed to get district summary: ' + err.message });
  }
});

/**
 * Latest 3 sales of every project in a rowid list, so each one near a street is listed however old
 * its last sale. Unnamed landed homes share one name per street: all their sales since `since` count too.
 * flatType: the room buttons' real flat types, matched to private units by size.
 */
function latestSalesPerProject(rowids, since, flatType) {
  const groups = flatType && flatType !== 'ALL'
    ? [...new Set(String(flatType).toUpperCase().split(',').map(t => FLAT_TO_GROUP[t.trim()]).filter(Boolean))] : null;
  return db.prepare(`
    SELECT month, project, street_name, property_type, floor_area_sqm, resale_price, price_per_sqm,
           tenure, remaining_lease_years, storey_range
    FROM (
      SELECT month, project, street_name, flat_type as property_type, floor_area_sqm, resale_price, price_per_sqm,
             flat_model as tenure, remaining_lease_years, storey_range,
             ROW_NUMBER() OVER (PARTITION BY project, street_name ORDER BY month DESC, resale_price DESC) AS rn
      FROM transactions
      WHERE ${ROWID_CLAUSE} AND resale_price IS NOT NULL
        ${groups ? `AND ${PRIVATE_SIZE_GROUP} IN (SELECT value FROM json_each(?))` : ''}
    )
    WHERE rn <= 3 OR (project = ? AND month >= ?)
    ORDER BY month DESC, resale_price DESC
    LIMIT 1500
  `).all(...[rowids, ...(groups ? [JSON.stringify(groups)] : []), LANDED_PROJECT, since]);
}

/**
 * GET /api/private/district-overview — Full overview for a district search
 * Returns private property data + HDB town data for the district
 * Query: ?district=16
 *    or  ?lat=&lng= — private sales within AREA_RADIUS_M of a point (no HDB data)
 *    or  ?near_street= — private sales within STREET_RADIUS_M of a street; flat_type filters the sales list
 */
app.get('/api/private/district-overview', (req, res) => {
  try {
    const { district, lat, lng, near_street, flat_type } = req.query;
    if (near_street && (typeof near_street !== 'string' || near_street.length > 200)) return res.status(400).json({ error: 'Invalid near_street' });
    const nearStreet = !district && near_street ? findNearStreet(near_street) : null;
    if (!district && near_street && !nearStreet) return res.status(404).json({ error: 'Street not found' });
    const isArea = !district && (!!nearStreet || (!!lat && !!lng));
    if (!district && !isArea) return res.status(400).json({ error: 'Missing district parameter' });
    if (district && !/^\d{1,2}$/.test(district)) return res.status(400).json({ error: 'district must be a 1 or 2 digit number' });

    const districtCode = isArea ? null : district.padStart(2, '0');
    let scopeClause = 'district = ?';
    let scopeParam = districtCode;
    let areaProjects = [];
    if (isArea) {
      const latF = parseFloat(lat);
      const lngF = parseFloat(lng);
      if (!nearStreet && !isSgCoord(latF, lngF)) {
        return res.status(400).json({ error: 'Invalid coordinates — must be within Singapore' });
      }
      areaProjects = nearStreet ? nearStreet.projects : findNearbyPrivateProjects(latF, lngF);
      const forProject = db.prepare(`
        SELECT rowid AS id FROM transactions
        WHERE project = ? AND street_name = ? AND dataset_source = 'URA_PRIVATE'
      `);
      scopeClause = ROWID_CLAUSE;
      scopeParam = JSON.stringify(areaProjects.flatMap(p => forProject.all(p.project, p.street_name).map(r => r.id)));
    }
    const monthsAgo12 = monthsAgoStr(12);
    const monthsAgo60 = monthsAgoStr(60);

    // Private property aggregate stats
    const privateSummary = db.prepare(`
      SELECT
        COUNT(*) as total_transactions,
        ROUND(AVG(resale_price)) as avg_price,
        ROUND(AVG(price_per_sqm), 0) as avg_psm,
        MIN(resale_price) as min_price,
        MAX(resale_price) as max_price
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE'
        AND ${scopeClause}
        AND resale_price IS NOT NULL
        AND month >= ?
    `).get(scopeParam, monthsAgo12);

    // A street page also lists places whose last sale is older than 12 months
    const streetSales = nearStreet ? latestSalesPerProject(scopeParam, monthsAgo12, flat_type) : [];
    if (!privateSummary || privateSummary.total_transactions === 0) {
      return res.json({
        found: false, district: districtCode,
        ...(nearStreet ? { recent_transactions: streetSales, project_coords: areaProjects } : {}),
      });
    }

    // Top projects
    const topProjects = db.prepare(`
      SELECT
        project, street_name, district, market_segment,
        COUNT(*) as tx_count,
        ROUND(AVG(resale_price)) as avg_price,
        ROUND(AVG(price_per_sqm)) as avg_psm,
        ROUND(AVG(floor_area_sqm), 1) as avg_area,
        MIN(month) as earliest,
        MAX(month) as latest
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND ${scopeClause}
        AND resale_price IS NOT NULL AND month >= ?
        AND ${NOT_GENERIC_PROJECT}
      GROUP BY project
      ORDER BY tx_count DESC
      LIMIT 20
    `).all(scopeParam, monthsAgo12);

    // Prices by property type
    // type_of_sale is URA's code: 1 = new sale by the developer, 2 = sub-sale, 3 = resale. New launches
    // cost far more than resales, so each group also carries both averages (sub-sales count as resales).
    const pricesByType = db.prepare(`
      SELECT
        ${PRIVATE_CARD_TYPE} as property_type,
        ${PRIVATE_SIZE_GROUP} as size_group,
        COUNT(*) as count,
        ROUND(AVG(resale_price)) as avg_price,
        ROUND(AVG(price_per_sqm)) as avg_psm,
        ROUND(AVG(floor_area_sqm), 1) as avg_area,
        ROUND(AVG(CASE WHEN type_of_sale = '1' THEN price_per_sqm END)) as new_avg_psm,
        ROUND(AVG(CASE WHEN type_of_sale != '1' THEN price_per_sqm END)) as resale_avg_psm
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND ${scopeClause}
        AND resale_price IS NOT NULL AND month >= ?
      GROUP BY property_type, size_group ORDER BY avg_price
    `).all(scopeParam, monthsAgo12);

    // Price trend (last 60 months)
    const trendData = db.prepare(`
      SELECT
        month, COUNT(*) as count,
        ROUND(AVG(resale_price)) as avg_price,
        ROUND(AVG(price_per_sqm), 0) as avg_psm
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND ${scopeClause}
        AND resale_price IS NOT NULL AND month >= ?
      GROUP BY month ORDER BY month ASC
    `).all(scopeParam, monthsAgo60);

    // Calculate trend
    let priceTrend = { '6m_change': 0, '1y_change': 0, '3y_change': 0, '5y_change': 0, direction: 'stable' };
    if (trendData.length >= 2) {
      const monthsAgo6 = monthsAgoStr(6);
      const monthsAgo12m = monthsAgoStr(12);
      const monthsAgo36 = monthsAgoStr(36);

      const recent6m = trendData.filter(m => m.month >= monthsAgo6);
      const recent12m = trendData.filter(m => m.month >= monthsAgo12m);
      const recent36m = trendData.filter(m => m.month >= monthsAgo36);

      priceTrend['6m_change'] = trendPct(recent6m, 'avg_psm');
      priceTrend['1y_change'] = trendPct(recent12m, 'avg_psm');
      priceTrend['3y_change'] = trendPct(recent36m, 'avg_psm');
      priceTrend['5y_change'] = trendPct(trendData, 'avg_psm');

      if (priceTrend['1y_change'] > 2) priceTrend.direction = 'rising';
      else if (priceTrend['1y_change'] < -2) priceTrend.direction = 'falling';
    }

    // Price distribution
    const allPrices = db.prepare(`
      SELECT resale_price FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND ${scopeClause}
        AND resale_price IS NOT NULL AND month >= ?
      ORDER BY resale_price ASC LIMIT 10000
    `).all(scopeParam, monthsAgo12).map(r => r.resale_price);

    const pricePercentiles = {
      p10: percentile(allPrices, 10),
      p25: percentile(allPrices, 25),
      p50: percentile(allPrices, 50),
      p75: percentile(allPrices, 75),
      p90: percentile(allPrices, 90),
    };

    const minPrice = allPrices.length > 0 ? allPrices[0] : 0;
    const maxPrice = allPrices.length > 0 ? allPrices[allPrices.length - 1] : 0;
    const binCount = 20;
    const binWidth = Math.max(50000, Math.ceil((maxPrice - minPrice) / binCount / 50000) * 50000);
    const bins = [];
    const counts = [];
    for (let i = 0; i <= binCount; i++) {
      const binStart = Math.floor(minPrice / binWidth) * binWidth + i * binWidth;
      bins.push(binStart);
      const count = allPrices.filter(p => p >= binStart && p < binStart + binWidth).length;
      counts.push(count);
    }

    // Recent transactions
    const recentTransactions = nearStreet ? streetSales : db.prepare(`
      SELECT
        month, project, street_name, flat_type as property_type, floor_area_sqm,
        resale_price, price_per_sqm, flat_model as tenure,
        remaining_lease_years, storey_range
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND ${scopeClause}
        AND resale_price IS NOT NULL${isArea ? ' AND month >= ?' : ''}
      ORDER BY month DESC, resale_price DESC LIMIT 200
    `).all(...(isArea ? [scopeParam, monthsAgo12] : [scopeParam]));

    // Project coordinates for map
    const projectCoords = isArea ? areaProjects : db.prepare(`
      SELECT project, street_name, latitude, longitude
      FROM project_coords WHERE district = ?
    `).all(districtCode);

    // Related HDB towns
    const relatedTowns = DISTRICT_TO_TOWNS[districtCode] || [];

    // HDB trend for related towns (dual-line chart)
    let hdbTrendData = [];
    if (relatedTowns.length > 0) {
      const townPlaceholders = relatedTowns.map(() => '?').join(',');
      hdbTrendData = db.prepare(`
        SELECT month, COUNT(*) as count, ROUND(AVG(price_per_sqm), 0) as avg_psm
        FROM transactions
        WHERE dataset_source != 'URA_PRIVATE'
          AND town IN (${townPlaceholders})
          AND resale_price IS NOT NULL AND month >= ?
        GROUP BY month ORDER BY month ASC
      `).all(...relatedTowns, monthsAgo60);
    }

    // === HDB TRANSACTIONS FROM RELATED TOWNS ===
    let hdbTransactions = [];
    if (relatedTowns.length > 0) {
      const townClause = `AND town IN (${relatedTowns.map(() => '?').join(',')})`;
      const townParams = relatedTowns;

      hdbTransactions = db.prepare(`
        SELECT month, town, flat_type, block, street_name, storey_range,
               floor_area_sqm, flat_model, remaining_lease_years, resale_price, price_per_sqm
        FROM transactions
        WHERE dataset_source != 'URA_PRIVATE'
          ${townClause}
          AND resale_price IS NOT NULL
        ORDER BY month DESC, resale_price DESC
        LIMIT 500
      `).all(...townParams);
    }

    // Merge transactions: private and HDB, sorted by date then price
    const allTransactions = [...(recentTransactions || []), ...hdbTransactions]
      .sort((a, b) => {
        const dateCompare = (b.month || '').localeCompare(a.month || '');
        if (dateCompare !== 0) return dateCompare;
        return (b.resale_price || 0) - (a.resale_price || 0);
      });

    // District label
    const districtLabel = isArea ? null : (DISTRICT_LABELS[districtCode] || `D${districtCode}`);

    res.json({
      found: true,
      district: districtCode,
      district_label: districtLabel,
      related_hdb_towns: relatedTowns,
      summary: privateSummary,
      top_projects: topProjects,
      prices_by_type: pricesByType,
      price_trend: priceTrend,
      trend_data: trendData,
      hdb_trend_data: hdbTrendData,
      price_percentiles: pricePercentiles,
      distribution: { bins, counts },
      recent_transactions: allTransactions,
      project_coords: projectCoords.filter(p => p.latitude && p.longitude),
    });
  } catch (err) {
    console.error('Error in /api/private/district-overview:', err);
    res.status(500).json({ error: 'Failed to get district overview: ' + err.message });
  }
});

/**
 * GET /api/private/property-types — List all private property types
 */
app.get('/api/private/property-types', (req, res) => {
  try {
    const types = db.prepare(`
      SELECT flat_type, COUNT(*) as count
      FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND flat_type != ''
      GROUP BY flat_type ORDER BY count DESC
    `).all();
    res.json({ property_types: types });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch property types' });
  }
});

/**
 * GET /api/nearby-hdb — Get nearby HDB transactions given lat/lng coordinates
 * Used by private property searches to also show nearby HDB transactions on the map
 */
app.get('/api/nearby-hdb', async (req, res) => {
  try {
    const { lat, lng } = req.query;
    if (!lat || !lng) return res.status(400).json({ error: 'Missing lat or lng' });

    const latF = parseFloat(lat);
    const lngF = parseFloat(lng);
    if (!isSgCoord(latF, lngF)) {
      return res.status(400).json({ error: 'Invalid coordinates — must be within Singapore' });
    }

    // 1. Find nearby HDB blocks by distance from hdb_block_coords. Widen in steps —
    // a fixed 500m misses sites (e.g. newer estates) whose nearest existing blocks
    // are a few hundred metres further out but still clearly "nearby" on the map.
    // Mirrors the ladder /api/bto/project-overview already uses for its comps.
    let nearbyBlocks = [];
    for (const radiusM of [500, 1000, 2000]) {
      nearbyBlocks = findNearbyHdbBlocks(latF, lngF, radiusM);
      if (nearbyBlocks.length > 0) break;
    }

    // Build coord lookup and exact block-pair keys (same pattern as /api/area-overview)
    const coordByKey = {};
    for (const b of nearbyBlocks) {
      coordByKey[`${b.block}|${b.street_name}`] = { lat: b.lat, lng: b.lng };
    }
    const blockKeys = Object.keys(coordByKey);
    const nearbyStreets = [...new Set(nearbyBlocks.map(b => b.street_name))];

    const monthsAgo12 = monthsAgoStr(12);

    // 2. Get HDB transactions for exact nearby blocks, last 12 months.
    // Skip the query entirely when no blocks were found — an empty IN (...) clause
    // is invalid SQL, and there's nothing to look up anyway.
    let transactions = [];
    if (blockKeys.length > 0) {
      const blockClause = blockKeys.map(() => '?').join(',');
      const rawTransactions = db.prepare(`
        SELECT month, town, flat_type, block, street_name, storey_range,
               floor_area_sqm, flat_model, remaining_lease_years, resale_price, price_per_sqm
        FROM transactions
        WHERE dataset_source != 'URA_PRIVATE'
          AND (block || '|' || street_name) IN (${blockClause})
          AND resale_price IS NOT NULL
          AND month >= ?
        ORDER BY month DESC, resale_price DESC
        LIMIT 200
      `).all(...blockKeys, monthsAgo12);

      // Attach lat/lng from hdb_block_coords — no geocoding needed on the client
      transactions = rawTransactions.map(tx => {
        const key = `${tx.block}|${tx.street_name}`;
        const coords = coordByKey[key] || {};
        return { ...tx, lat: coords.lat ?? null, lng: coords.lng ?? null };
      });
    }

    // 4. Also get nearby private projects from project_coords — independent of
    // whether any HDB blocks were found above (an area can be condo-dense but
    // HDB-sparse, e.g. a new coastal BTO site) — bounding box is
    // only the index prefilter; exact haversine ≤ 800m decides inclusion.
    const PROJECT_RADIUS_M = 800;
    const nearbyProjects = db.prepare(`
      SELECT pc.project, pc.street_name, pc.district, pc.market_segment, pc.latitude, pc.longitude,
             COUNT(t.rowid) as tx_count,
             ROUND(AVG(t.resale_price)) as avg_price,
             ROUND(AVG(t.price_per_sqm)) as avg_psm
      FROM project_coords pc
      JOIN transactions t ON t.project = pc.project AND t.street_name = pc.street_name
        AND t.dataset_source = 'URA_PRIVATE'
      WHERE pc.latitude BETWEEN ? AND ?
        AND pc.longitude BETWEEN ? AND ?
      GROUP BY pc.project, pc.street_name
      ORDER BY tx_count DESC
    `).all(
      latF - 0.0072, latF + 0.0072,
      lngF - 0.0074, lngF + 0.0074
    )
      .map(p => ({ ...p, dist_m: Math.round(haversineM(latF, lngF, p.latitude, p.longitude)) }))
      .filter(p => p.dist_m <= PROJECT_RADIUS_M)
      .slice(0, 40);

    // Get top 10 recent transactions for each nearby (project, street)
    let nearbyProjectTxs = [];
    if (nearbyProjects.length > 0) {
      const placeholders = nearbyProjects.map(() => '(?, ?)').join(',');
      nearbyProjectTxs = db.prepare(`
        SELECT project, street_name, month, flat_type as property_type, floor_area_sqm, resale_price, price_per_sqm,
               remaining_lease_years, flat_model as tenure, storey_range
        FROM transactions
        WHERE (project, street_name) IN (VALUES ${placeholders}) AND dataset_source = 'URA_PRIVATE'
        ORDER BY month DESC, resale_price DESC
      `).all(...nearbyProjects.flatMap(p => [p.project, p.street_name]));

      // Group by project + street
      const txByProject = {};
      for (const tx of nearbyProjectTxs) {
        const k = `${tx.project}|${tx.street_name}`;
        if (!txByProject[k]) txByProject[k] = [];
        if (txByProject[k].length < 10) txByProject[k].push(tx);
      }
      for (const proj of nearbyProjects) {
        proj.recent_transactions = txByProject[`${proj.project}|${proj.street_name}`] || [];
      }
    }

    res.json({ transactions, streets: nearbyStreets, nearby_projects: nearbyProjects });
  } catch (err) {
    console.error('Error in /api/nearby-hdb:', err);
    res.status(500).json({ error: 'Failed to get nearby HDB: ' + err.message });
  }
});

/**
 * GET /api/valuation — Fair value + Deal Score for a specific flat.
 * Subject block via ?postal=XXXXXX or ?block=&street=.
 * Without ?price: returns subject + block_facts only (powers the chip UI).
 * With ?price (and optional flat_type / storey_range / area_sqm overrides):
 * adds a valuation from storey-adjusted nearby comparables.
 */
app.get('/api/valuation', (req, res) => {
  try {
    const { postal, block, street, price, flat_type, storey_range, area_sqm } = req.query;

    // --- Resolve subject block ---
    let blockRow = null;
    if (postal) {
      if (!/^\d{6}$/.test(postal)) return res.status(400).json({ error: 'postal must be a 6-digit code' });
      blockRow = db.prepare(
        'SELECT block, street_name, lat, lng, postal FROM hdb_block_coords WHERE postal = ? LIMIT 1'
      ).get(postal);
    } else if (block && street) {
      if (block.length > 10 || street.length > 200) return res.status(400).json({ error: 'block or street too long' });
      blockRow = db.prepare(
        'SELECT block, street_name, lat, lng, postal FROM hdb_block_coords WHERE block = ? AND street_name = ? LIMIT 1'
      ).get(block.toUpperCase(), street.toUpperCase());
    } else {
      return res.status(400).json({ error: 'Provide postal, or block and street' });
    }
    if (!blockRow) return res.json({ found: false, message: 'Block not found' });

    // --- Block facts: full history for this exact block ---
    const blockTxs = db.prepare(`
      SELECT month, town, flat_type, floor_area_sqm, storey_range, remaining_lease_years,
             resale_price, price_per_sqm
      FROM transactions
      WHERE block = ? AND street_name = ? AND dataset_source != 'URA_PRIVATE'
        AND resale_price IS NOT NULL
      ORDER BY month DESC
    `).all(blockRow.block, blockRow.street_name);
    if (blockTxs.length === 0) {
      return res.json({ found: false, message: 'No transaction history for this block' });
    }

    const town = blockTxs[0].town;
    const latestMonth = db.prepare('SELECT MAX(month) as m FROM transactions').get().m;

    // Remaining lease today: latest transaction with lease data, minus elapsed time.
    // (One block = one lease start, so any row works; prefer the freshest.)
    let leaseNow = null;
    const leaseTx = blockTxs.find(t => t.remaining_lease_years != null);
    if (leaseTx) {
      leaseNow = Math.round((leaseTx.remaining_lease_years - monthsBetween(leaseTx.month, latestMonth) / 12) * 10) / 10;
    }

    // Group history by flat type for the chip UI
    const byType = {};
    for (const t of blockTxs) {
      if (!byType[t.flat_type]) byType[t.flat_type] = { flat_type: t.flat_type, count: 0, areas: new Set(), storey_ranges: new Set() };
      byType[t.flat_type].count++;
      if (t.floor_area_sqm != null) byType[t.flat_type].areas.add(t.floor_area_sqm);
      if (t.storey_range) byType[t.flat_type].storey_ranges.add(t.storey_range);
    }
    const storeyStart = r => parseInt(r) || 0;
    const flatTypes = Object.values(byType)
      .sort((a, b) => b.count - a.count)
      .map(t => ({
        flat_type: t.flat_type,
        count: t.count,
        areas: [...t.areas].sort((a, b) => a - b),
        storey_ranges: [...t.storey_ranges].sort((a, b) => storeyStart(a) - storeyStart(b)),
      }));

    // --- Subject: params override inferred defaults ---
    const subjectType = flat_type ? flat_type.toUpperCase().slice(0, 30) : flatTypes[0].flat_type;
    const typeFacts = flatTypes.find(t => t.flat_type === subjectType);
    // Most common area for the chosen type (mode over that type's rows)
    let subjectArea = null;
    if (area_sqm) {
      subjectArea = parseFloat(area_sqm);
      if (!(subjectArea >= 20 && subjectArea <= 350)) return res.status(400).json({ error: 'area_sqm out of range (20–350)' });
    } else if (typeFacts) {
      const areaCounts = {};
      for (const t of blockTxs) {
        if (t.flat_type === subjectType && t.floor_area_sqm != null) {
          areaCounts[t.floor_area_sqm] = (areaCounts[t.floor_area_sqm] || 0) + 1;
        }
      }
      const best = Object.entries(areaCounts).sort((a, b) => b[1] - a[1])[0];
      subjectArea = best ? parseFloat(best[0]) : null;
    }
    const subjectStorey = storey_range ? storey_range.toUpperCase().slice(0, 20) : null;

    const subject = {
      block: blockRow.block,
      street_name: blockRow.street_name,
      town,
      postal: blockRow.postal,
      lat: blockRow.lat,
      lng: blockRow.lng,
      flat_type: subjectType,
      floor_area_sqm: subjectArea,
      storey_range: subjectStorey,
      remaining_lease_years: leaseNow,
    };
    const blockFacts = { flat_types: flatTypes, remaining_lease_years: leaseNow };

    if (price === undefined) {
      return res.json({ found: true, subject, block_facts: blockFacts });
    }

    // --- Valuation ---
    const askingPrice = parseFloat(price);
    if (!(askingPrice >= 50000 && askingPrice <= 5000000)) {
      return res.status(400).json({ error: 'price out of range (50,000–5,000,000)' });
    }
    if (!subjectArea) {
      return res.json({ found: true, subject, block_facts: blockFacts, valuation: null, valuation_message: 'No floor area known for this flat type — pass area_sqm' });
    }

    const monthsAgo12 = monthsAgoStr(12);

    // Comps: same flat type, last 12 months, within radius; optional lease band ±10y
    const fetchComps = (radiusM, useLease) => {
      const blocks = findNearbyHdbBlocks(blockRow.lat, blockRow.lng, radiusM);
      if (blocks.length === 0) return [];
      const distByKey = {};
      for (const b of blocks) distByKey[`${b.block}|${b.street_name}`] = b.dist_m;
      const keys = Object.keys(distByKey);
      let q = `
        SELECT month, block, street_name, storey_range, floor_area_sqm,
               remaining_lease_years, resale_price, price_per_sqm
        FROM transactions
        WHERE dataset_source != 'URA_PRIVATE' AND resale_price IS NOT NULL
          AND price_per_sqm IS NOT NULL AND flat_type = ? AND month >= ?
          AND (block || '|' || street_name) IN (${keys.map(() => '?').join(',')})
      `;
      const params = [subjectType, monthsAgo12, ...keys];
      if (useLease && leaseNow != null) {
        q += ' AND remaining_lease_years BETWEEN ? AND ?';
        params.push(leaseNow - 10, leaseNow + 10);
      }
      return db.prepare(q).all(...params)
        .map(c => ({ ...c, dist_m: distByKey[`${c.block}|${c.street_name}`] ?? null }));
    };

    const MIN_COMPS = 8;
    let comps = fetchComps(500, true);
    let radiusUsed = 500;
    let leaseFiltered = true;
    let townFallback = false;
    if (comps.length < MIN_COMPS) { comps = fetchComps(1000, true); radiusUsed = 1000; }
    if (comps.length < MIN_COMPS) { comps = fetchComps(1000, false); leaseFiltered = false; }
    if (comps.length < MIN_COMPS) {
      townFallback = true;
      radiusUsed = null;
      comps = db.prepare(`
        SELECT month, block, street_name, storey_range, floor_area_sqm,
               remaining_lease_years, resale_price, price_per_sqm
        FROM transactions
        WHERE dataset_source != 'URA_PRIVATE' AND resale_price IS NOT NULL
          AND price_per_sqm IS NOT NULL AND town = ? AND flat_type = ? AND month >= ?
      `).all(town, subjectType, monthsAgo12).map(c => ({ ...c, dist_m: null }));
    }
    if (comps.length === 0) {
      return res.json({ found: true, subject, block_facts: blockFacts, valuation: null, valuation_message: 'Not enough comparable sales to estimate a fair value' });
    }

    // Storey premium buckets for this town + type (last 24 months).
    // Lease-banded to the subject when possible — without it, "high floor" buckets
    // are dominated by newer (pricier, longer-lease) blocks and overstate the premium.
    const storeyBuckets = {};
    let bucketQuery = `
      SELECT storey_range, AVG(price_per_sqm) as avg_psm, COUNT(*) as c
      FROM transactions
      WHERE town = ? AND flat_type = ? AND month >= ?
        AND storey_range IS NOT NULL AND price_per_sqm IS NOT NULL
    `;
    const bucketParams = [town, subjectType, monthsAgoStr(24)];
    if (leaseNow != null) {
      bucketQuery += ' AND remaining_lease_years BETWEEN ? AND ?';
      bucketParams.push(leaseNow - 10, leaseNow + 10);
    }
    for (const r of db.prepare(bucketQuery + ' GROUP BY storey_range').all(...bucketParams)) {
      storeyBuckets[r.storey_range] = { avg_psm: r.avg_psm, c: r.c };
    }

    let storeyAdjusted = false;
    for (const c of comps) {
      const f = computeStoreyFactor(storeyBuckets, subjectStorey, c.storey_range);
      if (f !== 1) storeyAdjusted = true;
      c.adjusted_psm = Math.round(c.price_per_sqm * f);
    }

    const adjustedPsms = comps.map(c => c.adjusted_psm);
    const fairPsm = median(adjustedPsms);
    const fairValue = Math.round(fairPsm * subjectArea);
    const fairLow = Math.round(percentile(adjustedPsms, 25) * subjectArea);
    const fairHigh = Math.round(percentile(adjustedPsms, 75) * subjectArea);
    const askingPsm = askingPrice / subjectArea;
    const deviation = (askingPsm - fairPsm) / fairPsm;
    const score = dealScore(deviation);
    const verdict = score >= 70 ? 'Good deal' : score >= 45 ? 'Fair price' : 'Premium';
    const percentileRank = Math.round(adjustedPsms.filter(p => p <= askingPsm).length / adjustedPsms.length * 100);
    const confidence = (!townFallback && leaseFiltered && radiusUsed === 500 && comps.length >= 15) ? 'high'
      : !townFallback ? 'medium' : 'low';

    // Nearest + freshest comps first; cap payload at 20
    const compsOut = [...comps]
      .sort((a, b) => (a.dist_m ?? Infinity) - (b.dist_m ?? Infinity) || (a.month < b.month ? 1 : -1))
      .slice(0, 20);

    res.json({
      found: true,
      subject,
      block_facts: blockFacts,
      valuation: {
        asking_price: askingPrice,
        asking_psm: Math.round(askingPsm),
        fair_value: fairValue,
        fair_low: fairLow,
        fair_high: fairHigh,
        fair_psm: fairPsm,
        deal_score: score,
        verdict,
        percentile_rank: percentileRank,
        confidence,
        comps_used: comps.length,
        radius_m: radiusUsed,
        lease_filtered: leaseFiltered,
        storey_adjusted: storeyAdjusted,
        months_window: 12,
        data_as_of: latestMonth,
        comps: compsOut,
      },
    });
  } catch (err) {
    console.error('Error in /api/valuation:', err);
    res.status(500).json({ error: 'Failed to compute valuation: ' + err.message });
  }
});

// ============================================================
// BTO LAUNCHES ENDPOINTS
// ============================================================

// Launch status from application window, by the date in Singapore (UTC+8). today defaults to now;
// injectable for tests.
function launchStatus(applicationStart, applicationEnd, today = new Date()) {
  const t = new Date(today.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  if (!applicationStart || t < applicationStart) return 'upcoming';
  if (applicationEnd && t <= applicationEnd) return 'open';
  return 'closed';
}

app.get('/api/bto/launches', (req, res) => {
  try {
    const rows = db.prepare(`SELECT * FROM bto_projects ORDER BY launch_id DESC, project ASC`).all();
    const launchMap = new Map();
    for (const r of rows) {
      if (!launchMap.has(r.launch_id)) {
        launchMap.set(r.launch_id, {
          launch_id: r.launch_id,
          label: r.launch_label,
          status: launchStatus(r.application_start, r.application_end),
          application_start: r.application_start,
          application_end: r.application_end,
          projects: new Map(),
        });
      }
      const launch = launchMap.get(r.launch_id);
      if (!launch.projects.has(r.project)) {
        launch.projects.set(r.project, {
          project: r.project,
          display_name: r.display_name,
          town: r.town,
          classification: r.classification,
          location_desc: r.location_desc,
          lat: r.lat,
          lng: r.lng,
          waiting_months: r.waiting_months,
          total_units: 0,
          flats: [],
        });
      }
      const proj = launch.projects.get(r.project);
      if (r.bto_label) {
        proj.flats.push({
          bto_label: r.bto_label,
          resale_flat_type: r.resale_flat_type,
          floor_area_sqm: r.floor_area_sqm,
          units: r.units,
          price_min: r.price_min,
          price_max: r.price_max,
        });
        proj.total_units += (r.units || 0);
      }
    }
    const launches = [...launchMap.values()].map(l => ({ ...l, projects: [...l.projects.values()] }));
    res.json({ launches });
  } catch (err) {
    console.error('Error in /api/bto/launches:', err);
    res.status(500).json({ error: 'Failed to fetch BTO launches: ' + err.message });
  }
});

app.get('/api/bto/projects', (req, res) => {
  try {
    const { q, limit } = req.query;
    const limitVal = Math.min(parseInt(limit) || 20, 50);

    if (!q || q.trim().length < 2) {
      return res.json({ projects: [] });
    }
    if (q.length > 200) return res.status(400).json({ error: 'Query too long' });

    const searchPattern = `%${q.toUpperCase().trim()}%`;
    const projects = db.prepare(`
      SELECT DISTINCT project, display_name, town, classification, launch_id
      FROM bto_projects
      WHERE UPPER(project) LIKE ?
      ORDER BY launch_id DESC
      LIMIT ?
    `).all(searchPattern, limitVal);

    res.json({ projects });
  } catch (err) {
    console.error('Error in /api/bto/projects:', err);
    res.status(500).json({ error: 'Failed to search BTO projects: ' + err.message });
  }
});

// The BTO project's own resale transactions (via BTO_PROJECT_BLOCKS), or null when the
// project has no known blocks or hasn't reached MOP (no resale under 95y remaining lease).
function btoProjectResale(project, town, flats) {
  const blocks = BTO_PROJECT_BLOCKS[project.toUpperCase()] || [];
  if (blocks.length === 0) return null;
  const keys = new Set(blocks.map(b => `${b.block}|${b.street_name}`));
  const blockNos = [...new Set(blocks.map(b => b.block))];
  const query = (withTown) => db.prepare(`
    SELECT month, flat_type, block, street_name, storey_range, floor_area_sqm, flat_model,
           resale_price, price_per_sqm, remaining_lease_years
    FROM transactions
    WHERE dataset_source != 'URA_PRIVATE' AND resale_price IS NOT NULL
      ${withTown ? 'AND town = ?' : ''} AND block IN (${blockNos.map(() => '?').join(',')})
    ORDER BY month DESC
  `).all(...(withTown ? [town] : []), ...blockNos).filter(t => keys.has(`${t.block}|${t.street_name}`));
  // town narrows the scan via idx_transactions_town; retry without it in case the BTO
  // record's town label differs from HDB's resale town naming.
  let txs = query(true);
  if (txs.length === 0) txs = query(false);
  txs = txs.filter(t => t.remaining_lease_years != null && t.remaining_lease_years < BTO_MOP_REMAINING_LEASE);
  if (txs.length === 0) return null;

  const cutoff12 = monthsAgoStr(12);
  const types = [...new Set(txs.map(t => t.flat_type))].sort();
  const by_type = types.map(flatType => {
    const all = txs.filter(t => t.flat_type === flatType);
    const recent = all.filter(t => t.month >= cutoff12);
    const basis = recent.length > 0 ? recent : all;
    const medianPrice = median(basis.map(t => t.resale_price));
    const flat = flats.find(f => f.resale_flat_type === flatType && f.price_min != null);
    const launchMid = flat ? Math.round((flat.price_min + (flat.price_max ?? flat.price_min)) / 2) : null;
    return {
      flat_type: flatType,
      count: all.length,
      count_12m: recent.length,
      basis: recent.length > 0 ? '12m' : 'all',
      median_price: medianPrice,
      median_psm: median(basis.map(t => t.price_per_sqm).filter(v => v != null)),
      min_price: Math.min(...basis.map(t => t.resale_price)),
      max_price: Math.max(...basis.map(t => t.resale_price)),
      latest_month: all[0].month,
      launch_price_mid: launchMid,
      change_pct: launchMid && medianPrice ? Math.round((medianPrice / launchMid - 1) * 100) : null,
    };
  });

  return {
    block_count: blocks.length,
    blocks: [...new Set(txs.map(t => `${t.block} ${t.street_name}`))].sort(),
    total_count: txs.length,
    first_resale_month: txs[txs.length - 1].month,
    by_type,
    transactions: txs.slice(0, 200),
  };
}

app.get('/api/bto/project-overview', (req, res) => {
  try {
    const { slug } = req.query;
    if (slug && slug.length > 200) return res.status(400).json({ error: 'slug parameter too long' });
    // `slug` lets /bto/<slug> deep links resolve the exact project — keys like
    // "JADE SPRING @ YISHUN (PHASE 1)" can't be recovered from the slug by a text search.
    // An unknown slug falls through to the not-found 404 below, not a 400.
    let project = req.query.project;
    if (!project && slug) {
      project = slugToBtoProject(slug)?.project;
      if (!project) return res.status(404).json({ error: 'Project not found' });
    }
    if (!project) return res.status(400).json({ error: 'Missing project parameter' });
    if (project.length > 200) return res.status(400).json({ error: 'project parameter too long' });

    const rows = db.prepare(`SELECT * FROM bto_projects WHERE UPPER(project) = ?`).all(project.toUpperCase().trim());
    if (rows.length === 0) return res.status(404).json({ error: 'Project not found' });

    const head = rows[0];
    const flats = rows.filter(r => r.bto_label).map(r => ({
      bto_label: r.bto_label,
      resale_flat_type: r.resale_flat_type,
      floor_area_sqm: r.floor_area_sqm,
      units: r.units,
      price_min: r.price_min,
      price_max: r.price_max,
    }));

    const MIN_COMPS = 5;
    const monthsAgo12 = monthsAgoStr(12);

    const fetchBtoComps = (radiusM, flatType) => {
      if (head.lat == null || head.lng == null) return [];
      const blocks = findNearbyHdbBlocks(head.lat, head.lng, radiusM);
      if (blocks.length === 0) return [];
      const keys = blocks.map(b => `${b.block}|${b.street_name}`);
      return db.prepare(`
        SELECT town, resale_price, price_per_sqm, remaining_lease_years
        FROM transactions
        WHERE dataset_source != 'URA_PRIVATE' AND resale_price IS NOT NULL
          AND price_per_sqm IS NOT NULL AND flat_type = ? AND month >= ?
          AND (block || '|' || street_name) IN (${keys.map(() => '?').join(',')})
      `).all(flatType, monthsAgo12, ...keys);
    };

    const comparison = [...new Set(flats.map(f => f.resale_flat_type).filter(Boolean))].map(flatType => {
      let comps = fetchBtoComps(1000, flatType);
      let comps_basis = '1000m';
      if (comps.length < MIN_COMPS) { comps = fetchBtoComps(2000, flatType); comps_basis = '2000m'; }
      if (comps.length < MIN_COMPS) {
        comps = db.prepare(`
          SELECT resale_price, price_per_sqm, remaining_lease_years FROM transactions
          WHERE dataset_source != 'URA_PRIVATE' AND resale_price IS NOT NULL AND price_per_sqm IS NOT NULL
            AND town = ? AND flat_type = ? AND month >= ?
        `).all(head.town, flatType, monthsAgo12);
        comps_basis = 'town';
        // A new town (Tengah) has hardly any resales yet: use the nearest flats in other towns
        for (const radius of comps.length < MIN_COMPS ? [3000, 4000, 5000] : []) {
          const further = fetchBtoComps(radius, flatType);
          if (further.length >= MIN_COMPS) { comps = further; comps_basis = `${radius}m`; break; }
        }
      }
      const salesPerTown = {};
      for (const c of comps) if (c.town) salesPerTown[c.town] = (salesPerTown[c.town] || 0) + 1;
      const prices = comps.map(c => c.resale_price);
      const psms = comps.map(c => c.price_per_sqm);
      const leases = comps.map(c => c.remaining_lease_years).filter(l => l != null);
      const resale_median = median(prices);
      const flat = flats.find(f => f.resale_flat_type === flatType);
      const discount_pct = (resale_median && flat && flat.price_min != null && flat.price_max != null)
        ? Math.round((1 - ((flat.price_min + flat.price_max) / 2) / resale_median) * 100)
        : null;
      return {
        resale_flat_type: flatType,
        comps_count: comps.length,
        comps_basis: comps.length > 0 ? comps_basis : null,
        comps_towns: Object.keys(salesPerTown).sort((a, b) => salesPerTown[b] - salesPerTown[a]), // most sales first
        resale_median,
        resale_p25: prices.length ? Math.round(percentile(prices, 25)) : null,
        resale_p75: prices.length ? Math.round(percentile(prices, 75)) : null,
        resale_median_psm: psms.length ? median(psms) : null,
        median_remaining_lease: leases.length ? Math.round(median(leases)) : null,
        discount_pct,
      };
    });

    res.json({
      project: head.project,
      display_name: head.display_name,
      town: head.town,
      classification: head.classification,
      launch_id: head.launch_id,
      launch_label: head.launch_label,
      status: launchStatus(head.application_start, head.application_end),
      application_start: head.application_start,
      application_end: head.application_end,
      location_desc: head.location_desc,
      lat: head.lat,
      lng: head.lng,
      waiting_months: head.waiting_months,
      flats,
      comparison,
      hdb_quoted_resale: HDB_QUOTED_RESALE[head.project] || [],
      project_resale: btoProjectResale(head.project, head.town, flats),
    });
  } catch (err) {
    console.error('Error in /api/bto/project-overview:', err);
    res.status(500).json({ error: 'Failed to fetch BTO project overview: ' + err.message });
  }
});

// ============================================================
// SEO ENDPOINTS (for Cloudflare Pages Function / bot requests)
// ============================================================

const SEO_BASE_URL = process.env.SEO_BASE_URL || 'https://worthit.canlah.app';

// Slug helpers
function townToSlug(town) {
  return town.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function slugToTown(slug) {
  const s = slug.toUpperCase().replace(/-/g, ' ');
  if (!db) return null;
  const towns = db.prepare("SELECT DISTINCT town FROM transactions WHERE dataset_source != 'URA_PRIVATE'").all().map(r => r.town);
  // Exact match after normalization
  const exact = towns.find(t => t.replace(/[^A-Z0-9]/g, ' ') === s.replace(/[^A-Z0-9]/g, ' '));
  if (exact) return exact;
  // Try matching with slashes (KALLANG/WHAMPOA → kallang-whampoa)
  return towns.find(t => townToSlug(t) === slug) || null;
}

// slug → project for every private project, built once per DB handle. On a slug collision
// (e.g. "D'LEEDON" vs "DLEEDON") the project with more transactions wins.
let privateSlugCache = { db: null, map: null };
function privateSlugMap() {
  if (privateSlugCache.db !== db) {
    const map = new Map();
    const rows = db.prepare(`
      SELECT project FROM transactions WHERE dataset_source = 'URA_PRIVATE' AND ${NOT_GENERIC_PROJECT}
      GROUP BY project ORDER BY COUNT(*) DESC
    `).all();
    for (const { project } of rows) {
      const slug = townToSlug(project);
      if (!map.has(slug)) map.set(slug, project);
    }
    privateSlugCache = { db, map };
  }
  return privateSlugCache.map;
}

// Exact slug match first — the fuzzy LIKE fallback alone sent e.g. /private/eco to
// ECOPOLITAN and /private/the-canopy to THE CLEMENT CANOPY (more transactions win).
// The fallback still serves old or hand-typed slugs that don't round-trip exactly.
function slugToProject(slug) {
  if (!db) return null;
  const exact = privateSlugMap().get(slug);
  if (exact) return exact;
  const searchPattern = `%${slug.replace(/-/g, '%')}%`;
  return db.prepare(`
    SELECT project FROM transactions
    WHERE dataset_source = 'URA_PRIVATE' AND UPPER(project) LIKE ? AND ${NOT_GENERIC_PROJECT}
    GROUP BY project ORDER BY COUNT(*) DESC LIMIT 1
  `).get(searchPattern)?.project || null;
}

// The streets a private project's sales are on, each with its position (null when unknown), main street
// first: the named one with the most sales. Most projects have one; a few span two or three, even across districts.
function projectStreets(project, { flat_type, district } = {}) {
  const only = { flat_type, district };
  const filters = Object.keys(only).filter(k => only[k] != null);
  return db.prepare(`
    SELECT t.street_name, t.district, t.market_segment, pc.latitude, pc.longitude FROM (
      SELECT street_name, district, market_segment, COUNT(*) AS sales FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND project = ?${filters.map(k => ` AND ${k} = ?`).join('')}
      GROUP BY street_name
    ) t
    LEFT JOIN project_coords pc ON pc.project = ? AND pc.street_name = COALESCE(t.street_name, '')
    ORDER BY COALESCE(t.street_name, '') = '', t.sales DESC, t.street_name
  `).all(project, ...filters.map(k => only[k]), project);
}

// Exact round-trip slug → BTO project (unlike slugToProject's fuzzy LIKE + tx-count
// tiebreak, which is unsafe here — BTO rows have zero transactions to break ties with,
// and BTO names collide more, e.g. SEMBAWANG PORTICO vs SEMBAWANG BROOK).
function slugToBtoProject(slug) {
  if (!db) return null;
  const rows = db.prepare('SELECT DISTINCT project, display_name FROM bto_projects').all();
  return rows.find(r => townToSlug(r.display_name || r.project) === slug) || null;
}

// Year an EC reached MOP, or null when the data can't tell. URA data only starts about 5 years
// back, so the first resale we hold is often years after MOP. It marks the MOP only when it isn't
// at the start of the data and the lease began 7-11 years earlier (build ~3-4 years, then 5 of MOP).
function ecMopYear(firstResale) {
  const dataStart = db.prepare("SELECT MIN(month) AS m FROM transactions WHERE dataset_source = 'URA_PRIVATE'").get().m;
  if (firstResale.remaining_lease_years == null || monthsBetween(dataStart, firstResale.month) < 12) return null;
  const leaseAge = 99 - firstResale.remaining_lease_years;
  return leaseAge >= 7 && leaseAge <= 11 ? parseInt(firstResale.month.substring(0, 4)) : null;
}

// Flat-type slug helpers — power /hdb/<town>/<flat-type> programmatic pages
const FLAT_TYPE_SLUGS = {
  '2 ROOM': '2-room',
  '3 ROOM': '3-room',
  '4 ROOM': '4-room',
  '5 ROOM': '5-room',
};
const SLUG_TO_FLAT_TYPE = Object.fromEntries(Object.entries(FLAT_TYPE_SLUGS).map(([k, v]) => [v, k]));
// Each room button / slug page covers several real flat types (keep in sync with ROOM_GROUPS in app.js)
const FLAT_GROUPS = {
  '2 ROOM': ['1 ROOM', '2 ROOM'],
  '3 ROOM': ['3 ROOM'],
  '4 ROOM': ['4 ROOM'],
  '5 ROOM': ['5 ROOM', 'EXECUTIVE', 'MULTI-GENERATION'],
};
const FLAT_TO_GROUP = Object.fromEntries(Object.entries(FLAT_GROUPS).flatMap(([g, ts]) => ts.map(t => [t, g])));
// SQL fragment + args matching every real flat type in a group, e.g. ' AND flat_type IN (?,?,?)'
function flatGroupClause(group) {
  const types = FLAT_GROUPS[group];
  return { sql: ` AND flat_type IN (${types.map(() => '?').join(',')})`, args: types };
}
// Real-type counts → counts per group, dropping unknown types: [{flat_type, cnt}] → {group: cnt}
function sumByGroup(rows) {
  const out = {};
  for (const r of rows) {
    const g = FLAT_TO_GROUP[r.flat_type];
    if (g) out[g] = (out[g] || 0) + r.cnt;
  }
  return out;
}
// '4 ROOM' -> '4 Room', '5 ROOM' -> '5 Room+' (the group also covers Executive and 3Gen)
function flatTypeLabel(ft) {
  return titleCase(ft) + (ft === '5 ROOM' ? '+' : '');
}

// 'YYYY-MM' -> 'Month YYYY' (freshness display)
function fmtMonthYear(ym) {
  if (!ym) return '';
  const [y, m] = ym.split('-');
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${months[parseInt(m, 10) - 1]} ${y}`;
}

// Render a FAQ array (same shape used for FAQPage JSON-LD) as visible prose Q&A.
// FAQ rich results are deprecated, but the prose still wins featured snippets / AI Overviews.
function faqsToHtml(faqs) {
  if (!faqs || !faqs.length) return '';
  return `<h3 style="font-size:1rem;font-weight:600;margin:1.5rem 0 0.5rem">Frequently Asked Questions</h3>` +
    faqs.map(f => `<div style="margin-bottom:0.75rem">
    <p style="font-weight:600;margin-bottom:0.25rem">${f.name}</p>
    <p style="color:#4b5563;margin:0">${f.acceptedAnswer.text}</p>
  </div>`).join('');
}

function titleCase(str) {
  return str.replace(/\w\S*/g, w => w.charAt(0) + w.slice(1).toLowerCase());
}

function fmtPrice(p) {
  if (!p) return 'N/A';
  // Round to thousands first so e.g. 999,600 becomes $1.00M, not "$1000k".
  const k = Math.round(p / 1000);
  if (k >= 1000) return `$${(p / 1000000).toFixed(2)}M`;
  if (p >= 1000) return `$${k}k`;
  return `$${Math.round(p)}`;
}

// Launch price range. For many older launches we only have the "from" price.
function fmtPriceRange(min, max) {
  if (min && max) return min === max ? fmtPrice(min) : `${fmtPrice(min)}–${fmtPrice(max)}`;
  if (min) return `from ${fmtPrice(min)}`;
  return max ? `up to ${fmtPrice(max)}` : '--';
}

function fmtPsf(psm) {
  if (!psm) return 'N/A';
  return `$${Math.round(psm / 10.7639).toLocaleString('en-US')} psf`;
}

// ============================================================
// TOWN COMPARISON (/compare/<a>-vs-<b>[-vs-<c>][/<flat-type>])
// ============================================================

// Parse a /compare/ route into resolved towns. Returns null for anything that isn't a valid
// 2–3 distinct-town comparison (unknown town, duplicate, bad flat-type slug) so the caller
// leaves the default canonical in place and the soft-404 guard noindexes it.
function parseCompareRoute(route) {
  const m = route.match(/^\/compare\/([^/]+)(?:\/([^/]+))?$/);
  if (!m) return null;
  const slugs = m[1].split('-vs-');
  if (slugs.length < 2 || slugs.length > 3 || slugs.some(s => !s)) return null;
  const towns = slugs.map(s => slugToTown(s));
  if (towns.some(t => !t) || new Set(towns).size !== towns.length) return null;
  let flatType = null;
  if (m[2]) {
    flatType = SLUG_TO_FLAT_TYPE[m[2]];
    if (!flatType) return null;
  }
  // Canonical order: alphabetical by slug, so a-vs-b and b-vs-a share one URL
  const sorted = towns.map(t => ({ town: t, slug: townToSlug(t) })).sort((a, b) => a.slug.localeCompare(b.slug));
  return { towns: sorted.map(t => t.town), slugs: sorted.map(t => t.slug), flatType, ftSlug: m[2] || null };
}

function comparePath(slugs, ftSlug) {
  return `/compare/${slugs.join('-vs-')}${ftSlug ? `/${ftSlug}` : ''}`;
}

// Town centroid = mean lat/lng of the town's blocks in hdb_block_coords. Built once per DB handle.
let townCentroidCache = { db: null, map: null };
function townCentroids() {
  if (townCentroidCache.db !== db) {
    const map = {};
    try {
      const rows = db.prepare(`
        SELECT t.town, AVG(c.lat) AS lat, AVG(c.lng) AS lng
        FROM (SELECT DISTINCT town, block, street_name FROM transactions WHERE dataset_source != 'URA_PRIVATE') t
        JOIN hdb_block_coords c ON c.block = t.block AND c.street_name = t.street_name
        GROUP BY t.town
      `).all();
      for (const r of rows) map[r.town] = { lat: r.lat, lng: r.lng };
    } catch (err) {
      console.warn('Town centroid lookup failed:', err.message);
    }
    townCentroidCache = { db, map };
  }
  return townCentroidCache.map;
}

// Sitemap pairs for /compare/ pages: each town's K nearest towns by centroid distance, plus
// any pair sharing a private-property district (TOWN_TO_DISTRICTS). The district map alone
// yields only 18 pairs and leaves e.g. Bedok, Marine Parade and Woodlands without a partner;
// centroid distance catches real neighbours across district lines (Bedok–Tampines,
// Woodlands–Sembawang). Sorted nearest first, capped. Without coords, district pairs only.
const COMPARE_NEIGHBOURS = 3;
const COMPARE_MAX_PAIRS = 50;
function compareTownPairs(towns) {
  const cent = townCentroids();
  const dist = (a, b) => (cent[a] && cent[b])
    ? haversineM(cent[a].lat, cent[a].lng, cent[b].lat, cent[b].lng) : Infinity;
  const pairs = new Map();
  const add = (a, b) => {
    const [x, y] = [a, b].sort((p, q) => townToSlug(p).localeCompare(townToSlug(q)));
    const key = `${x}|${y}`;
    if (!pairs.has(key)) pairs.set(key, { towns: [x, y], dist: dist(x, y) });
  };
  for (const a of towns) {
    towns.filter(b => b !== a && dist(a, b) !== Infinity)
      .sort((b, c) => dist(a, b) - dist(a, c))
      .slice(0, COMPARE_NEIGHBOURS)
      .forEach(b => add(a, b));
    const da = TOWN_TO_DISTRICTS[a] || [];
    for (const b of towns) {
      if (b !== a && (TOWN_TO_DISTRICTS[b] || []).some(d => da.includes(d))) add(a, b);
    }
  }
  return [...pairs.values()]
    .sort((p, q) => p.dist - q.dist || p.towns.join().localeCompare(q.towns.join()))
    .slice(0, COMPARE_MAX_PAIRS)
    .map(p => p.towns);
}

// Clamp a description to ≤160 chars at a word boundary
function clampDescription(s, max = 160) {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  return cut.slice(0, cut.lastIndexOf(' ')).replace(/[,;:–—\s]+$/, '') + '…';
}

// Fill `meta` for a /compare/ route. Leaves it untouched for invalid routes (→ noindex).
function compareSeoMetadata(route, meta, { freshnessNote, dateModified }) {
  const cmp = parseCompareRoute(route);
  if (!cmp || !db) return;
  const m12 = monthsAgoStr(12);
  const m24 = monthsAgoStr(24);
  const { sql: ftClause, args: ftArgs } = cmp.flatType ? flatGroupClause(cmp.flatType) : { sql: '', args: [] };
  // True medians (SQLite has no MEDIAN), matching the "Median" figures the compare cards show
  // from /api/area-overview. Rows are fetched per town and reduced with median().
  const curStmt = db.prepare(`
    SELECT resale_price, price_per_sqm
    FROM transactions WHERE town = ? AND resale_price IS NOT NULL AND month >= ? AND dataset_source != 'URA_PRIVATE'${ftClause}
  `);
  const prevStmt = db.prepare(`
    SELECT price_per_sqm
    FROM transactions WHERE town = ? AND month >= ? AND month < ? AND dataset_source != 'URA_PRIVATE'${ftClause}
  `);
  const medPsmOf = rows => {
    const v = median(rows.map(r => r.price_per_sqm).filter(p => p != null));
    return v == null ? null : Math.round(v);
  };
  const stats = cmp.towns.map((town, i) => {
    const cur = curStmt.all(town, m12, ...ftArgs);
    const curPsm = medPsmOf(cur);
    const prevPsm = medPsmOf(prevStmt.all(town, m24, m12, ...ftArgs));
    const yoy = curPsm && prevPsm ? Math.round((curPsm - prevPsm) / prevPsm * 100) : null;
    return { town, slug: cmp.slugs[i], display: titleCase(town), cnt: cur.length, medPrice: median(cur.map(r => r.resale_price)) || 0, medPsm: curPsm || 0, yoy };
  });

  const ftLabel = cmp.flatType ? flatTypeLabel(cmp.flatType) : null;
  const names = stats.map(s => s.display).join(' vs ');
  const year = new Date().getFullYear();
  const thin = stats.every(s => s.cnt === 0);
  // A flat-type comparison with no recent sales anywhere consolidates to the all-types page
  meta.canonical = SEO_BASE_URL + comparePath(cmp.slugs, thin ? null : cmp.ftSlug);
  meta.title = ftLabel
    ? `${ftLabel} HDB: ${names} Resale Prices ${year} | WorthIt`
    : `${names} HDB Resale Prices ${year} — Compared | WorthIt`;
  const subject = ftLabel ? `${ftLabel} HDB` : 'HDB';
  const perTown = stats.filter(s => s.cnt > 0).map(s => `${s.display} ${fmtPrice(s.medPrice)} (${fmtPsf(s.medPsm)})`).join(' vs ');
  meta.description = clampDescription(perTown
    ? `${names} ${subject} resale, last 12 months: ${perTown}. Compare prices, trends & volume side by side.`
    : `Compare ${subject} resale prices in ${names} side by side: median price, $psf, 1-year change and sales volume.`);
  meta.og_title = `${names}: ${subject} Resale Prices Compared`;
  meta.og_description = meta.description;
  meta.og_url = meta.canonical;
  if (thin) return;

  const cell = 'padding:6px 12px;border-bottom:1px solid #e5e7eb';
  const rows = stats.map(s => {
    const href = `/hdb/${s.slug}${cmp.ftSlug ? `/${cmp.ftSlug}` : ''}`;
    return `
      <tr>
        <td style="${cell}"><a href="${href}" style="color:#3b82f6;text-decoration:none">${s.display}</a></td>
        <td style="${cell};text-align:right">${s.cnt ? fmtPrice(s.medPrice) : 'N/A'}</td>
        <td style="${cell};text-align:right">${s.cnt ? fmtPsf(s.medPsm) : 'N/A'}</td>
        <td style="${cell};text-align:right">${s.yoy != null ? `${s.yoy >= 0 ? '+' : ''}${s.yoy}%` : 'N/A'}</td>
        <td style="${cell};text-align:right">${s.cnt.toLocaleString()}</td>
      </tr>`;
  }).join('');
  const th = 'padding:6px 12px;border-bottom:2px solid #e5e7eb';

  // Cross-links: other flat types for the same pair, or back to the all-types comparison
  const otherLinks = Object.entries(FLAT_TYPE_SLUGS)
    .filter(([ft]) => ft !== cmp.flatType)
    .map(([ft, slug]) => `<a href="${comparePath(cmp.slugs, slug)}" style="color:#3b82f6;text-decoration:none;white-space:nowrap">${flatTypeLabel(ft)}</a>`);
  if (cmp.flatType) otherLinks.unshift(`<a href="${comparePath(cmp.slugs, null)}" style="color:#3b82f6;text-decoration:none;white-space:nowrap">All flat types</a>`);

  meta.json_ld = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name: `${names} ${subject} Resale Prices Compared`,
    description: meta.description,
    url: meta.canonical,
    dateModified,
  });
  meta.content_html = `<section id="seo-content" style="padding:2rem 1rem;margin-top:1rem;border-top:1px solid #e5e7eb">
  <h2 style="font-size:1.25rem;font-weight:700;margin-bottom:0.75rem">${names}: ${subject} Resale Prices Compared</h2>
  <p style="color:#4b5563;margin-bottom:1rem">Median ${subject} resale prices over the last 12 months, with year-on-year change in median price per sqft.</p>
  <table style="width:100%;border-collapse:collapse;font-size:0.9rem;margin-bottom:1.5rem">
    <thead><tr style="background:#f3f4f6">
      <th style="${th};text-align:left">Town</th>
      <th style="${th};text-align:right">Median Price</th>
      <th style="${th};text-align:right">Median PSF</th>
      <th style="${th};text-align:right">1-Year Change</th>
      <th style="${th};text-align:right">Transactions (12m)</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <h3 style="font-size:1rem;font-weight:600;margin-bottom:0.5rem">Compare by Flat Type</h3>
  <p style="font-size:0.9rem;line-height:2;margin-bottom:1rem">${otherLinks.join(' &middot; ')}</p>
  ${freshnessNote}
</section>`;
}

/**
 * GET /api/seo/sitemap — Generate sitemap URLs
 */
let sitemapCache = { data: null, timestamp: 0 };
app.get('/api/seo/sitemap', (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: 'Database not ready' });

    const now = Date.now();
    if (sitemapCache.data && now - sitemapCache.timestamp < 86400000) {
      return res.json(sitemapCache.data);
    }

    const latestMonth = db.prepare("SELECT MAX(month) as m FROM transactions").get()?.m;
    const lastmod = latestMonth ? latestMonth + '-01' : new Date().toISOString().slice(0, 10);

    const urls = [{ url: SEO_BASE_URL + '/', changefreq: 'weekly', priority: '1.0', lastmod }];

    // Static content pages (About / Methodology / Data Sources — E-E-A-T)
    for (const page of ['about', 'methodology', 'data-sources']) {
      urls.push({ url: `${SEO_BASE_URL}/${page}`, changefreq: 'monthly', priority: '0.5', lastmod });
    }

    // Check My Price tool page (per-postal variants are noindex)
    urls.push({ url: `${SEO_BASE_URL}/check`, changefreq: 'monthly', priority: '0.6', lastmod });

    // HDB towns
    const towns = db.prepare("SELECT DISTINCT town FROM transactions WHERE dataset_source != 'URA_PRIVATE' ORDER BY town").all();
    for (const t of towns) {
      urls.push({
        url: `${SEO_BASE_URL}/hdb/${townToSlug(t.town)}`,
        changefreq: 'weekly',
        priority: '0.9',
        lastmod,
      });
    }

    // Town × flat-type pages — only combos with enough recent data to avoid thin pages
    const townTypes = db.prepare(`
      SELECT town, flat_type, COUNT(*) as cnt
      FROM transactions
      WHERE dataset_source != 'URA_PRIVATE' AND month >= ?
      GROUP BY town, flat_type
    `).all(monthsAgoStr(24));
    const byTown = {};
    for (const tt of townTypes) (byTown[tt.town] ||= []).push(tt);
    for (const [town, rows] of Object.entries(byTown)) {
      for (const [group, cnt] of Object.entries(sumByGroup(rows))) {
        if (cnt < 5) continue;
        urls.push({
          url: `${SEO_BASE_URL}/hdb/${townToSlug(town)}/${FLAT_TYPE_SLUGS[group]}`,
          changefreq: 'weekly',
          priority: '0.6',
          lastmod,
        });
      }
    }

    // District pages
    for (const d of Object.keys(DISTRICT_LABELS)) {
      urls.push({
        url: `${SEO_BASE_URL}/district/${d}`,
        changefreq: 'weekly',
        priority: '0.8',
        lastmod,
      });
    }

    // Top private projects (by transaction count, limited to keep sitemap reasonable)
    const projects = db.prepare(`
      SELECT project FROM transactions
      WHERE dataset_source = 'URA_PRIVATE' AND ${NOT_GENERIC_PROJECT}
      GROUP BY project ORDER BY COUNT(*) DESC LIMIT 200
    `).all();
    for (const p of projects) {
      urls.push({
        url: `${SEO_BASE_URL}/private/${townToSlug(p.project)}`,
        changefreq: 'monthly',
        priority: '0.7',
        lastmod,
      });
    }

    // BTO launches — small dataset (~40 projects), no cap needed. lastmod/changefreq here
    // are BTO-specific, NOT the global resale-data `lastmod` above (that reflects resale
    // transaction recency, which is meaningless for launch content). A launch with
    // confirmed HDB application dates uses that date (stable, real); a still-provisional
    // launch (no dates yet) uses today and a daily changefreq, since that page's content
    // can change at any time before HDB's official announcement.
    const todayStr = new Date().toISOString().slice(0, 10);
    urls.push({ url: `${SEO_BASE_URL}/bto`, changefreq: 'daily', priority: '0.7', lastmod: todayStr });
    const btoProjects = db.prepare(`
      SELECT DISTINCT project, display_name, application_start FROM bto_projects WHERE bto_label != '' AND bto_label IS NOT NULL
    `).all();
    for (const p of btoProjects) {
      urls.push({
        url: `${SEO_BASE_URL}/bto/${townToSlug(p.display_name || p.project)}`,
        changefreq: p.application_start ? 'monthly' : 'daily',
        priority: '0.6',
        lastmod: p.application_start || todayStr,
      });
    }

    // Town comparison pages — adjacent pairs only (see compareTownPairs)
    for (const pair of compareTownPairs(towns.map(t => t.town))) {
      urls.push({ url: SEO_BASE_URL + comparePath(pair.map(townToSlug), null), changefreq: 'weekly', priority: '0.5', lastmod });
    }

    sitemapCache = { data: { urls }, timestamp: now };
    res.json({ urls });
  } catch (err) {
    console.error('Error in /api/seo/sitemap:', err);
    res.status(500).json({ error: 'Failed to generate sitemap' });
  }
});

/**
 * GET /api/seo/metadata — Generate SEO metadata for a route
 * Query: ?route=/hdb/bedok
 */
app.get('/api/seo/metadata', (req, res) => {
  try {
    const { route } = req.query;
    if (!route) return res.status(400).json({ error: 'Missing route parameter' });
    if (route.length > 500) return res.status(400).json({ error: 'route parameter too long' });

    let meta = {
      title: 'WorthIt — Singapore HDB Resale Prices & Property Transaction Checker',
      description: 'Check HDB resale prices, property transaction history, and fair value estimates for Singapore flats and condos. Analyze 370K+ transactions from data.gov.sg with price trends, distributions, and Deal Scores.',
      canonical: SEO_BASE_URL + '/',
      og_title: 'WorthIt — Singapore HDB & Condo Resale Price Tracker',
      og_description: 'Check HDB resale prices, condo transaction history, and fair market value for any Singapore property. Free tool powered by data.gov.sg.',
      json_ld: null,
      content_html: null,
      robots: null,
    };

    // Freshness signals (data refreshes daily; surface the data currency)
    const latestMonth = db ? db.prepare('SELECT MAX(month) as m FROM transactions').get()?.m : null;
    const dateModified = latestMonth ? latestMonth + '-01' : new Date().toISOString().slice(0, 10);
    const dataThrough = fmtMonthYear(latestMonth);
    const freshnessNote = dataThrough
      ? `<p style="font-size:0.8rem;color:#9ca3af;margin-top:1rem">Data updated through ${dataThrough}, sourced from HDB &amp; URA via data.gov.sg.</p>`
      : '';

    if (!route || route === '/') {
      // Homepage
      meta.json_ld = JSON.stringify({
        '@context': 'https://schema.org',
        '@graph': [
          {
            '@type': 'WebSite',
            '@id': SEO_BASE_URL + '/#website',
            url: SEO_BASE_URL + '/',
            name: 'WorthIt',
            description: 'Singapore HDB & Property Resale Price Tracker',
            potentialAction: {
              '@type': 'SearchAction',
              target: SEO_BASE_URL + '/?q={search_term_string}',
              'query-input': 'required name=search_term_string',
            },
          },
          {
            '@type': 'Organization',
            '@id': SEO_BASE_URL + '/#organization',
            name: 'WorthIt',
            url: SEO_BASE_URL + '/',
            logo: SEO_BASE_URL + '/logo.png',
          },
          {
            '@type': 'SoftwareApplication',
            name: 'WorthIt',
            url: SEO_BASE_URL + '/',
            applicationCategory: 'BusinessApplication',
            operatingSystem: 'Web',
            description: 'Free Singapore HDB & private property resale price checker — search any town, postal code, or project to view transaction history, price trends, and Deal Scores from data.gov.sg and URA records.',
            offers: { '@type': 'Offer', price: '0', priceCurrency: 'SGD' },
          },
          {
            '@type': 'FAQPage',
            mainEntity: [
              {
                '@type': 'Question',
                name: 'How to check HDB resale prices in Singapore?',
                acceptedAnswer: {
                  '@type': 'Answer',
                  text: 'Use WorthIt to search any HDB town and instantly view median resale prices, price trends, and transaction history. Data sourced from data.gov.sg covering 370,000+ HDB resale transactions across all Singapore towns.',
                },
              },
              {
                '@type': 'Question',
                name: 'What is a fair price for an HDB flat in Singapore?',
                acceptedAnswer: {
                  '@type': 'Answer',
                  text: 'A fair HDB price depends on town, flat type, floor level, remaining lease, and recent transactions. WorthIt shows price percentiles (10th to 90th), price per sqft benchmarks, and Deal Scores to help you assess fair value against comparable sales.',
                },
              },
              {
                '@type': 'Question',
                name: 'Where to find Singapore property transaction history?',
                acceptedAnswer: {
                  '@type': 'Answer',
                  text: 'WorthIt provides free access to Singapore property transaction records from HDB and URA data. Search by town, postal code, or project name to see past resale prices, price trends over 5 years, and detailed transaction maps.',
                },
              },
              {
                '@type': 'Question',
                name: 'How to check condo resale transaction prices in Singapore?',
                acceptedAnswer: {
                  '@type': 'Answer',
                  text: 'Search any private property or condo project name on WorthIt to view resale transaction prices, price per sqft, unit mix, and market segment (CCR/RCR/OCR) data sourced from URA records.',
                },
              },
              {
                '@type': 'Question',
                name: 'What is the Deal Score for HDB flats?',
                acceptedAnswer: {
                  '@type': 'Answer',
                  text: 'Deal Score compares a transaction\'s price per sqft against similar flats (same type and remaining lease) in the same area. Green markers indicate good value, while red indicates premium pricing. This helps buyers quickly assess whether a listing is fairly priced.',
                },
              },
            ],
          },
        ],
      });
    } else if (route.startsWith('/compare/')) {
      compareSeoMetadata(route, meta, { freshnessNote, dateModified });
    } else if (route === '/check' || route.startsWith('/check/')) {
      meta.title = 'Check an HDB Asking Price — Free Deal Score | WorthIt';
      meta.description = 'Enter a postal code and asking price to get a fair-value estimate, Deal Score, and comparable sales from real HDB resale transactions.';
      meta.canonical = `${SEO_BASE_URL}/check`;
      meta.og_title = meta.title;
      meta.og_description = meta.description;
      meta.og_url = meta.canonical;
      // Per-postal check URLs are user-specific — keep them out of the index
      if (route.startsWith('/check/')) meta.robots = 'noindex, follow';
    } else if (route.startsWith('/mrt/')) {
      const words = route.replace('/mrt/', '').replace(/[^a-z0-9]+/gi, ' ').trim();
      const station = titleCase(words.toUpperCase());
      meta.title = `Property Prices Near ${station} MRT — HDB & Condo Sales Within 800m | WorthIt`;
      meta.description = `HDB resale and private property sales within 800m of ${station} MRT station, with median prices and price trends.`;
      meta.canonical = `${SEO_BASE_URL}/mrt/${words.toLowerCase().replace(/ /g, '-')}`;
      meta.og_title = meta.title;
      meta.og_description = meta.description;
      meta.og_url = meta.canonical;
      meta.robots = 'noindex, follow'; // shareable, not a search landing page
    } else if (route.startsWith('/street/')) {
      const words = route.replace('/street/', '').replace(/[^a-z0-9]+/gi, ' ').trim();
      const street = titleCase(words.toUpperCase());
      meta.title = `Property Prices Near ${street} — HDB, Condo & Landed Sales Within 300m | WorthIt`;
      meta.description = `HDB resale, condo and landed sales within 300m of ${street}, with median prices and price trends.`;
      meta.canonical = `${SEO_BASE_URL}/street/${words.toLowerCase().replace(/ /g, '-')}`;
      meta.og_title = meta.title;
      meta.og_description = meta.description;
      meta.og_url = meta.canonical;
      meta.robots = 'noindex, follow'; // shareable, not a search landing page
    } else if (route === '/bto') {
      const townRows = db ? db.prepare(`
        SELECT DISTINCT town FROM bto_projects WHERE launch_id = (SELECT MAX(launch_id) FROM bto_projects)
      `).all().map(r => titleCase(r.town)) : [];
      meta.title = `HDB BTO Launches ${new Date().getFullYear()} — Prices & Resale Comparison | WorthIt`;
      meta.description = `Browse HDB BTO launches with indicative prices, flat types, and comparison against nearby resale flats.${townRows.length ? ` Latest: ${townRows.join(', ')}.` : ''}`;
      meta.canonical = `${SEO_BASE_URL}/bto`;
      meta.og_title = meta.title;
      meta.og_description = meta.description;

      const projectList = db ? db.prepare(`
        SELECT DISTINCT project, display_name, town, launch_id FROM bto_projects ORDER BY launch_id DESC
      `).all() : [];
      const linksHtml = projectList.map(p =>
        `<a href="/bto/${townToSlug(p.display_name || p.project)}" style="color:#3b82f6;text-decoration:none;display:block;padding:4px 0">${p.display_name} — ${titleCase(p.town)}</a>`
      ).join('');
      meta.content_html = `<section id="seo-content" style="padding:2rem 1rem;margin-top:1rem;border-top:1px solid #e5e7eb">
  <h2 style="font-size:1.25rem;font-weight:700;margin-bottom:0.75rem">HDB BTO Launches</h2>
  <p style="color:#4b5563;margin-bottom:1rem">Indicative prices, flat types, and a comparison against nearby resale transactions for recent and upcoming Build-To-Order launches.</p>
  ${linksHtml}
  ${freshnessNote}
</section>`;
      meta.json_ld = JSON.stringify({
        '@context': 'https://schema.org',
        '@graph': [{
          '@type': 'WebPage', name: 'HDB BTO Launches', description: meta.description, url: meta.canonical, dateModified,
          breadcrumb: { '@type': 'BreadcrumbList', itemListElement: [
            { '@type': 'ListItem', position: 1, name: 'Home', item: SEO_BASE_URL + '/' },
            { '@type': 'ListItem', position: 2, name: 'BTO Launches', item: meta.canonical },
          ]},
        }],
      });
    } else if (route.startsWith('/bto/')) {
      const slug = route.replace('/bto/', '');
      const hit = db ? slugToBtoProject(slug) : null;
      if (hit) {
        const rows = db.prepare('SELECT * FROM bto_projects WHERE project = ?').all(hit.project);
        const head = rows[0];
        const flats = rows.filter(r => r.bto_label);
        const townDisplay = titleCase(head.town);
        const prices = flats.flatMap(f => [f.price_min, f.price_max]).filter(Boolean);
        const priceLabel = prices.length ? `from ${fmtPrice(Math.min(...prices))}` : 'TBD';
        const flatTypesLabel = [...new Set(flats.map(f => f.resale_flat_type))].filter(Boolean).map(flatTypeLabel).join('/');
        const classSuffix = head.classification ? ` ${head.classification}` : '';
        const totalUnits = flats.reduce((s, f) => s + (f.units || 0), 0);
        // "November 2026 BTO (upcoming)" -> "November 2026" — a clean month/year for
        // sentences that already say "BTO"/"upcoming" themselves elsewhere.
        const launchMonthYear = head.launch_label.replace(/\s*(BTO|SERS).*$/i, '').trim();
        const isProvisional = launchStatus(head.application_start, head.application_end) === 'upcoming';
        // SERS replacement projects are listed with the BTO ones but were never a BTO launch
        const isSers = /SERS/.test(head.launch_label);
        const scheme = isSers ? 'SERS' : 'BTO';
        // Post-MOP projects: people search "<project> resale price", not the decade-old BTO price
        const projectResale = isProvisional ? null : btoProjectResale(head.project, head.town, flats);
        const studioOnly = flats.length > 0 && flats.every(f => /^Studio Apartment/i.test(f.bto_label));
        const resaleSummary = projectResale
          ? projectResale.by_type.map(t => `${flatTypeLabel(t.flat_type)} ${fmtPrice(t.median_price)}`).join(', ')
          : '';

        if (isProvisional) {
          // No official HDB launch yet — lead with "upcoming", not a price we don't have.
          meta.title = `${head.display_name} BTO — Upcoming ${launchMonthYear} Launch in ${townDisplay}${classSuffix} | WorthIt`;
          const upcoming = `${head.display_name} is an upcoming HDB BTO${classSuffix} project in ${townDisplay}, expected in the ${launchMonthYear} sales exercise.${totalUnits ? ` ~${totalUnits.toLocaleString()} units expected.` : ''}`;
          meta.description = [`${upcoming} See location and how nearby resale flats compare.`, `${upcoming} Compare nearby resale prices.`]
            .find(d => d.length <= 160) || `${upcoming} Compare nearby resale prices.`;
        } else if (projectResale) {
          meta.title = `${head.display_name} Resale Prices — ${projectResale.total_count} Sales Since MOP (${launchMonthYear} ${scheme}) | WorthIt`;
          // Longest variant that fits the ~160-char snippet: drop the launch price, then keep
          // only the two most-traded flat types.
          const topTwo = [...projectResale.by_type].sort((a, b) => b.count - a.count).slice(0, 2)
            .map(t => `${flatTypeLabel(t.flat_type)} ${fmtPrice(t.median_price)}`).join(', ');
          const descFor = (summary, withPrice) =>
            `${head.display_name}, ${townDisplay}: median resale ${summary}. ${isSers ? `Replacement flats for the ${launchMonthYear} SERS` : `Launched as a BTO${withPrice && prices.length ? ` ${priceLabel}` : ''} in ${launchMonthYear}`}. See all ${projectResale.total_count} resales since MOP.`;
          const variants = [descFor(resaleSummary, true), descFor(resaleSummary, false), descFor(topTwo, false)];
          meta.description = variants.find(d => d.length <= 160) || variants[variants.length - 1];
        } else {
          meta.title = isSers
            ? `${head.display_name} — ${flatTypesLabel} SERS Flats in ${townDisplay} (${launchMonthYear}) | WorthIt`
            : `${head.display_name} BTO Price — ${flatTypesLabel || 'Flats'} ${priceLabel} (${head.launch_label}) | WorthIt`;
          meta.description = prices.length
            ? [' See flats, prices & nearby resale comparison.', ' Compare nearby resale prices.', '']
                .map(tail => `${head.display_name} BTO in ${townDisplay}: ${priceLabel} excl. grants,${classSuffix} flat, ${head.launch_label}.${tail}`)
                .find((d, i, all) => d.length <= 160 || i === all.length - 1)
            : `${head.display_name} ${scheme} in ${townDisplay}${classSuffix ? ` (${classSuffix.trim()})` : ''}, ${head.launch_label}. Launch prices weren't published; see flats and how nearby resale flats compare.`;
        }
        meta.canonical = `${SEO_BASE_URL}/bto/${slug}`;
        meta.og_title = meta.title;
        meta.og_description = meta.description;

        // Town-basis resale medians for cheap FAQ prose (avoid the full 1000m/2000m ladder here)
        const townMedian = flats.length ? db.prepare(`
          SELECT flat_type, ROUND(AVG(resale_price)) as avg_price FROM transactions
          WHERE dataset_source != 'URA_PRIVATE' AND town = ? AND flat_type = ? AND month >= ?
          GROUP BY flat_type
        `).get(head.town, flats[0].resale_flat_type, monthsAgoStr(12)) : null;

        const faqs = [];
        if (isProvisional) {
          // Price-shaped FAQs don't make sense pre-launch — ask what's actually knowable.
          faqs.push({
            '@type': 'Question',
            name: `Which town is ${head.display_name} BTO in?`,
            acceptedAnswer: { '@type': 'Answer', text: `${head.display_name} is an upcoming HDB BTO project in ${townDisplay}${classSuffix ? `, classified as a ${head.classification} project` : ''}, expected in the ${launchMonthYear} sales exercise.` },
          });
          if (totalUnits) {
            faqs.push({
              '@type': 'Question',
              name: `How many units will ${head.display_name} BTO have?`,
              acceptedAnswer: { '@type': 'Answer', text: `${head.display_name} is expected to offer around ${totalUnits.toLocaleString()} units${flatTypesLabel ? ` across ${flatTypesLabel} flat types` : ''}. Exact figures will be confirmed when HDB officially launches the ${launchMonthYear} exercise.` },
            });
          }
          faqs.push({
            '@type': 'Question',
            name: `When can I apply for ${head.display_name} BTO?`,
            acceptedAnswer: { '@type': 'Answer', text: `${head.display_name} has not been officially launched yet — HDB has not announced application dates for the ${launchMonthYear} exercise. Check back closer to the date for the official HDB Flat Portal application window.` },
          });
        } else {
          // prices.length check (not flats.length) — a launched project can still have
          // flats with no price data in rare cases, and Math.min/max of an empty array
          // is +/-Infinity, which would otherwise leak into the FAQ text as "$InfinityM".
          if (prices.length) {
            faqs.push({
              '@type': 'Question',
              name: `How much does a flat at ${head.display_name} cost?`,
              acceptedAnswer: { '@type': 'Answer', text: `${head.display_name} flats ${flats.some(f => f.price_max) ? `range from ${fmtPrice(Math.min(...prices))} to ${fmtPrice(Math.max(...prices))}` : `start from ${fmtPrice(Math.min(...prices))}`} (excluding grants), across ${flats.map(f => f.bto_label).join(', ')}.` },
            });
          }
          if (head.waiting_months) {
            faqs.push({
              '@type': 'Question',
              name: `When will ${head.display_name} be completed?`,
              acceptedAnswer: { '@type': 'Answer', text: `${head.display_name} has an estimated waiting time of about ${Math.round(head.waiting_months / 12)} years (${head.waiting_months} months) from the ${head.launch_label} application.` },
            });
          }
          if (projectResale) {
            faqs.push({
              '@type': 'Question',
              name: `What is the resale price of flats at ${head.display_name}?`,
              acceptedAnswer: { '@type': 'Answer', text: `${head.display_name} is past its 5-year MOP and has had ${projectResale.total_count} resale transactions since ${projectResale.first_resale_month}. Median resale prices: ${projectResale.by_type.map(t => `${flatTypeLabel(t.flat_type)} ${fmtPrice(t.median_price)}${t.basis === '12m' ? ' (last 12 months)' : ''}${t.change_pct != null ? `, ${t.change_pct >= 0 ? 'up' : 'down'} ${Math.abs(t.change_pct)}% vs the launch price` : ''}`).join('; ')}.` },
            });
          }
          if (townMedian?.avg_price && (flats[0].price_min || flats[0].price_max) && !projectResale) {
            faqs.push({
              '@type': 'Question',
              name: `Is ${head.display_name} cheaper than resale flats nearby?`,
              acceptedAnswer: { '@type': 'Answer', text: `Resale ${flatTypeLabel(flats[0].resale_flat_type)} flats in ${townDisplay} have averaged ${fmtPrice(townMedian.avg_price)} in the past 12 months, with ${head.display_name}'s BTO flats priced ${fmtPriceRange(flats[0].price_min, flats[0].price_max)} (excluding grants, full 99-year lease${head.waiting_months ? `, but a ${Math.round(head.waiting_months / 12)}-year wait` : ''}).` },
            });
          }
        }

        const flatRows = flats.map(f => `<tr>
          <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb">${f.bto_label}</td>
          <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb;text-align:right">${f.floor_area_sqm ? `${Math.round(f.floor_area_sqm * 10.7639)} sqft` : '--'}</td>
          <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb;text-align:right">${f.units ?? '--'}</td>
          <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb;text-align:right">${fmtPriceRange(f.price_min, f.price_max)}</td>
        </tr>`).join('');

        meta.json_ld = JSON.stringify({
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'WebPage', name: `${head.display_name} ${scheme}`, description: meta.description, url: meta.canonical, dateModified,
              breadcrumb: { '@type': 'BreadcrumbList', itemListElement: [
                { '@type': 'ListItem', position: 1, name: 'Home', item: SEO_BASE_URL + '/' },
                { '@type': 'ListItem', position: 2, name: 'BTO Launches', item: `${SEO_BASE_URL}/bto` },
                { '@type': 'ListItem', position: 3, name: head.display_name, item: meta.canonical },
              ]},
            },
            ...(faqs.length ? [{ '@type': 'FAQPage', mainEntity: faqs }] : []),
          ],
        });

        meta.content_html = `<section id="seo-content" style="padding:2rem 1rem;margin-top:1rem;border-top:1px solid #e5e7eb">
  <h2 style="font-size:1.25rem;font-weight:700;margin-bottom:0.75rem">${head.display_name} —${classSuffix} ${scheme} in ${townDisplay}</h2>
  <p style="color:#4b5563;margin-bottom:1rem">${head.location_desc || ''} ${head.launch_label}. ${prices.length ? `Prices ${priceLabel} (excluding grants).` : isSers ? '' : flats.length ? 'Indicative prices have not been released yet.' : 'Details to be released at launch.'}</p>
  ${flats.length ? `<table style="width:100%;border-collapse:collapse;font-size:0.9rem;margin-bottom:1.5rem">
    <thead><tr style="background:#f3f4f6">
      <th style="padding:6px 12px;text-align:left;border-bottom:2px solid #e5e7eb">Flat Type</th>
      <th style="padding:6px 12px;text-align:right;border-bottom:2px solid #e5e7eb">Area</th>
      <th style="padding:6px 12px;text-align:right;border-bottom:2px solid #e5e7eb">Units</th>
      <th style="padding:6px 12px;text-align:right;border-bottom:2px solid #e5e7eb">Price (excl. grants)</th>
    </tr></thead><tbody>${flatRows}</tbody></table>` : ''}
  ${projectResale ? `<h3 style="font-size:1.1rem;font-weight:700;margin-bottom:0.5rem">${head.display_name} Resale Transactions</h3>
  <p style="color:#4b5563;margin-bottom:0.75rem">Past MOP: ${projectResale.total_count} resales since ${projectResale.first_resale_month} across blocks ${projectResale.blocks.map(b => b.split(' ')[0]).join(', ')}.</p>
  <table style="width:100%;border-collapse:collapse;font-size:0.9rem;margin-bottom:1.5rem">
    <thead><tr style="background:#f3f4f6">
      <th style="padding:6px 12px;text-align:left;border-bottom:2px solid #e5e7eb">Month</th>
      <th style="padding:6px 12px;text-align:left;border-bottom:2px solid #e5e7eb">Block</th>
      <th style="padding:6px 12px;text-align:left;border-bottom:2px solid #e5e7eb">Flat Type</th>
      <th style="padding:6px 12px;text-align:left;border-bottom:2px solid #e5e7eb">Storey</th>
      <th style="padding:6px 12px;text-align:right;border-bottom:2px solid #e5e7eb">Price</th>
    </tr></thead><tbody>${projectResale.transactions.slice(0, 10).map(t => `<tr>
      <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb">${t.month}</td>
      <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb">${t.block} ${t.street_name}</td>
      <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb">${flatTypeLabel(t.flat_type)}</td>
      <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb">${t.storey_range || ''}</td>
      <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb;text-align:right">${fmtPrice(t.resale_price)}</td>
    </tr>`).join('')}</tbody></table>` : ''}
  ${!projectResale && studioOnly && !isProvisional ? `<p style="color:#4b5563;margin-bottom:1rem">Studio Apartments carry a 30-year lease and can't be resold on the open market — no resale transactions exist.</p>` : ''}
  <p style="font-size:0.875rem;color:#6b7280">
    <a href="/hdb/${townToSlug(head.town)}" style="color:#3b82f6;text-decoration:none">View ${townDisplay} HDB resale prices &rarr;</a> ·
    <a href="/bto" style="color:#3b82f6;text-decoration:none">All BTO Launches &rarr;</a>
  </p>
  ${faqsToHtml(faqs)}
  ${freshnessNote}
</section>`;
      } else {
        meta.canonical = `${SEO_BASE_URL}/bto`;
        meta.robots = 'noindex, follow';
      }
    } else if (route.startsWith('/postal/')) {
      const postal = route.replace('/postal/', '').trim();
      if (/^\d{6}$/.test(postal) && db) {
        const block = db.prepare(
          'SELECT block, street_name FROM hdb_block_coords WHERE postal = ? LIMIT 1'
        ).get(postal);
        if (block) {
          const addr = `Blk ${block.block} ${titleCase(block.street_name)}`;
          meta.title = `${addr} HDB Resale Prices & Recent Sales | WorthIt`;
          meta.description = `Check HDB resale prices near ${addr}. View recent transactions, deal scores, and price trends for this location.`;
          meta.canonical = `${SEO_BASE_URL}/postal/${postal}`;
          meta.og_title = meta.title;
          meta.og_description = meta.description;
          meta.og_url = meta.canonical;
        } else {
          meta.title = `Property Prices Near Singapore ${postal} — HDB & Condo Sales Within 800m | WorthIt`;
          meta.description = `HDB resale and private property sales within 800m of Singapore ${postal}, with median prices and price trends.`;
          meta.canonical = `${SEO_BASE_URL}/postal/${postal}`;
          meta.og_title = meta.title;
          meta.og_description = meta.description;
          meta.og_url = meta.canonical;
          meta.robots = 'noindex, follow'; // any six digits land here
        }
      }
    } else if (/^\/hdb\/[^/]+\/[^/]+$/.test(route)) {
      // Town × flat-type page, e.g. /hdb/tampines/4-room
      const [, requestedSlug, ftSlug] = route.match(/^\/hdb\/([^/]+)\/([^/]+)$/);
      const town = slugToTown(requestedSlug);
      const townSlug = town && townToSlug(town); // every link uses the clean spelling, whatever was requested
      const flatType = SLUG_TO_FLAT_TYPE[ftSlug];
      if (town && flatType && db) {
        const townDisplay = titleCase(town);
        const ftLabel = flatTypeLabel(flatType);
        const year = new Date().getFullYear();
        const m12 = monthsAgoStr(12);
        const m24 = monthsAgoStr(24);
        const { sql: ftSql, args: ftArgs } = flatGroupClause(flatType);

        const cur = db.prepare(`
          SELECT COUNT(*) as cnt, ROUND(AVG(resale_price)) as avg_price, ROUND(AVG(price_per_sqm), 0) as avg_psm,
            ROUND(MIN(resale_price)) as min_price, ROUND(MAX(resale_price)) as max_price, ROUND(AVG(floor_area_sqm)) as avg_area
          FROM transactions WHERE town = ? AND resale_price IS NOT NULL AND month >= ? AND dataset_source != 'URA_PRIVATE'${ftSql}
        `).get(town, m12, ...ftArgs);

        const prev = db.prepare(`
          SELECT ROUND(AVG(price_per_sqm), 0) as avg_psm
          FROM transactions WHERE town = ? AND month >= ? AND month < ? AND dataset_source != 'URA_PRIVATE'${ftSql}
        `).get(town, m24, m12, ...ftArgs);

        const cnt = cur?.cnt || 0;
        const avgPrice = cur?.avg_price || 0;
        const avgPsm = cur?.avg_psm || 0;
        const prevPsm = prev?.avg_psm || 0;
        const yoyDir = avgPsm && prevPsm ? (avgPsm > prevPsm ? 'up' : avgPsm < prevPsm ? 'down' : 'stable') : null;
        const yoyPct = avgPsm && prevPsm ? Math.round(Math.abs(avgPsm - prevPsm) / prevPsm * 100) : 0;

        meta.canonical = `${SEO_BASE_URL}/hdb/${townSlug}/${ftSlug}`;

        if (cnt > 0) {
          meta.title = `${ftLabel} HDB Resale Price in ${townDisplay} ${year} — ${fmtPsf(avgPsm)} | WorthIt`;
          const ftRange = cur.min_price && cur.max_price && cur.min_price !== cur.max_price
            ? `, ${fmtPrice(cur.min_price)}–${fmtPrice(cur.max_price)}` : '';
          meta.description = `${ftLabel} HDB flats in ${townDisplay}: ${cnt.toLocaleString()} sales in 12 months, avg ${fmtPrice(avgPrice)} (${fmtPsf(avgPsm)})${ftRange}${yoyDir ? `, ${yoyDir} ${yoyPct}% YoY` : ''}. See trends, recent sales & Deal Scores.`;
          meta.og_title = `${ftLabel} HDB Resale Prices in ${townDisplay} — ${fmtPsf(avgPsm)} avg`;
          meta.og_description = `${cnt.toLocaleString()} ${ftLabel} transactions in ${townDisplay}.${yoyDir ? ` Prices ${yoyDir} ${yoyPct}% YoY.` : ''}`;

          // Sibling flat types in this town (cross-links)
          const siblings = Object.entries(sumByGroup(db.prepare(`
            SELECT flat_type, COUNT(*) as cnt FROM transactions
            WHERE town = ? AND month >= ? AND dataset_source != 'URA_PRIVATE'
            GROUP BY flat_type
          `).all(town, m24))).filter(([, cnt]) => cnt >= 5).map(([flat_type]) => ({ flat_type })).sort((a, b) => a.flat_type.localeCompare(b.flat_type));

          const faqs = [
            {
              '@type': 'Question',
              name: `What is the average resale price of a ${ftLabel} HDB flat in ${townDisplay}?`,
              acceptedAnswer: { '@type': 'Answer', text: `${ftLabel} HDB flats in ${townDisplay} averaged ${fmtPrice(avgPrice)} (${fmtPsf(avgPsm)}) over the last 12 months, based on ${cnt.toLocaleString()} resale transactions${cur?.avg_area ? ` with an average floor area of ${Math.round(cur.avg_area * 10.7639)} sqft` : ''}.` },
            },
          ];
          if (cur?.min_price && cur?.max_price) {
            faqs.push({
              '@type': 'Question',
              name: `What is the price range for ${ftLabel} flats in ${townDisplay}?`,
              acceptedAnswer: { '@type': 'Answer', text: `In the past 12 months, ${ftLabel} resale flats in ${townDisplay} transacted between ${fmtPrice(cur.min_price)} and ${fmtPrice(cur.max_price)}, depending on floor level, remaining lease, and exact location.` },
            });
          }
          if (yoyDir && yoyPct > 0) {
            faqs.push({
              '@type': 'Question',
              name: `Are ${ftLabel} HDB prices in ${townDisplay} rising?`,
              acceptedAnswer: { '@type': 'Answer', text: `${ftLabel} HDB resale prices in ${townDisplay} are ${yoyDir} ${yoyPct}% year-on-year, comparing average price per sqft over the past 12 months to the prior 12 months.` },
            });
          }

          meta.json_ld = JSON.stringify({
            '@context': 'https://schema.org',
            '@graph': [
              {
                '@type': 'WebPage',
                name: `${ftLabel} HDB Resale Prices in ${townDisplay}`,
                description: meta.description,
                url: meta.canonical,
                dateModified,
                breadcrumb: {
                  '@type': 'BreadcrumbList',
                  itemListElement: [
                    { '@type': 'ListItem', position: 1, name: 'Home', item: SEO_BASE_URL + '/' },
                    { '@type': 'ListItem', position: 2, name: `${townDisplay} HDB`, item: `${SEO_BASE_URL}/hdb/${townSlug}` },
                    { '@type': 'ListItem', position: 3, name: `${ftLabel}`, item: meta.canonical },
                  ],
                },
              },
              { '@type': 'FAQPage', mainEntity: faqs },
            ],
          });

          const siblingLinks = siblings
            .filter(s => s.flat_type !== flatType)
            .map(s => `<a href="/hdb/${townSlug}/${FLAT_TYPE_SLUGS[s.flat_type]}" style="color:#3b82f6;text-decoration:none;white-space:nowrap">${flatTypeLabel(s.flat_type)}</a>`)
            .join(' &middot; ');

          const relatedDistricts = (TOWN_TO_DISTRICTS[town] || [])
            .map(d => DISTRICT_LABELS[d] ? `<a href="/district/${d}" style="color:#3b82f6;text-decoration:none">${DISTRICT_LABELS[d]}</a>` : null)
            .filter(Boolean).join(' &middot; ');

          meta.content_html = `<section id="seo-content" style="padding:2rem 1rem;margin-top:1rem;border-top:1px solid #e5e7eb">
  <h2 style="font-size:1.25rem;font-weight:700;margin-bottom:0.75rem">${ftLabel} HDB Resale Prices in ${townDisplay}</h2>
  <p style="color:#4b5563;margin-bottom:1rem">
    Over the last 12 months, ${cnt.toLocaleString()} <strong>${ftLabel}</strong> HDB flats were resold in ${townDisplay} at an average of <strong>${fmtPrice(avgPrice)}</strong> (${fmtPsf(avgPsm)}).${cur?.min_price && cur?.max_price ? ` Prices ranged from ${fmtPrice(cur.min_price)} to ${fmtPrice(cur.max_price)}.` : ''}${yoyDir && yoyPct > 0 ? ` Prices are <strong>${yoyDir} ${yoyPct}%</strong> year-on-year.` : ''}
  </p>
  ${siblingLinks ? `<h3 style="font-size:1rem;font-weight:600;margin-bottom:0.5rem">Other Flat Types in ${townDisplay}</h3>
  <p style="font-size:0.9rem;line-height:2;margin-bottom:1rem">${siblingLinks}</p>` : ''}
  <p style="font-size:0.9rem;margin-bottom:1rem"><a href="/hdb/${townSlug}" style="color:#3b82f6;text-decoration:none">&larr; All ${townDisplay} HDB resale prices</a></p>
  ${relatedDistricts ? `<h3 style="font-size:1rem;font-weight:600;margin-bottom:0.5rem">Private Property Nearby</h3>
  <p style="font-size:0.9rem;line-height:1.9;margin-bottom:1rem">${relatedDistricts}</p>` : ''}
  ${faqsToHtml(faqs)}
  ${freshnessNote}
</section>`;
        } else {
          // No data for this combo — consolidate to the town page to avoid a thin/empty page
          meta.canonical = `${SEO_BASE_URL}/hdb/${townSlug}`;
          meta.title = `${ftLabel} HDB Resale Prices in ${townDisplay} | WorthIt`;
          meta.description = `Browse ${ftLabel} HDB resale prices and transaction history in ${townDisplay}, Singapore.`;
        }
      }
    } else if (route.startsWith('/hdb/')) {
      const town = slugToTown(route.replace('/hdb/', ''));
      const slug = town && townToSlug(town);
      if (town && db) {
        const townDisplay = titleCase(town);
        const monthsAgo12 = monthsAgoStr(12);
        const monthsAgo24 = monthsAgoStr(24);

        const summary = db.prepare(`
          SELECT COUNT(*) as tx_count, ROUND(AVG(resale_price)) as avg_price, ROUND(AVG(price_per_sqm), 0) as avg_psm
          FROM transactions WHERE town = ? AND resale_price IS NOT NULL AND month >= ? AND dataset_source != 'URA_PRIVATE'
        `).get(town, monthsAgo12);

        const byType = db.prepare(`
          SELECT flat_type, COUNT(*) as cnt, ROUND(AVG(resale_price)) as avg_price, ROUND(AVG(price_per_sqm), 0) as avg_psm
          FROM transactions WHERE town = ? AND month >= ? AND dataset_source != 'URA_PRIVATE'
            AND flat_type IN ('2 ROOM','3 ROOM','4 ROOM','5 ROOM','EXECUTIVE')
          GROUP BY flat_type ORDER BY flat_type
        `).all(town, monthsAgo12);

        const prevSummary = db.prepare(`
          SELECT ROUND(AVG(price_per_sqm), 0) as avg_psm
          FROM transactions WHERE town = ? AND month >= ? AND month < ? AND dataset_source != 'URA_PRIVATE'
        `).get(town, monthsAgo24, monthsAgo12);

        const txCount = summary?.tx_count || 0;
        const avgPrice = summary?.avg_price || 0;
        const avgPsm = summary?.avg_psm || 0;
        const prevAvgPsm = prevSummary?.avg_psm || 0;
        const yoyDir = avgPsm && prevAvgPsm ? (avgPsm > prevAvgPsm ? 'up' : avgPsm < prevAvgPsm ? 'down' : 'stable') : null;
        const yoyPct = avgPsm && prevAvgPsm ? Math.round(Math.abs(avgPsm - prevAvgPsm) / prevAvgPsm * 100) : 0;

        const otherTowns = db.prepare("SELECT DISTINCT town FROM transactions WHERE dataset_source != 'URA_PRIVATE' ORDER BY town").all().map(r => r.town).filter(t => t !== town);

        // BTO projects in this town — surfaces fresh launch content from the site's
        // highest-authority, most-crawled pages.
        const townBtoProjects = db.prepare(`
          SELECT DISTINCT project, display_name, launch_id, launch_label, application_start, application_end
          FROM bto_projects WHERE town = ? ORDER BY launch_id DESC
        `).all(town);

        meta.title = `${townDisplay} HDB Resale Price ${new Date().getFullYear()} — ${fmtPsf(avgPsm)} Avg | WorthIt`;
        meta.description = `${townDisplay} HDB resale prices: ${txCount.toLocaleString()} sales in 12 months, avg ${fmtPrice(avgPrice)} (${fmtPsf(avgPsm)})${yoyDir ? `, ${yoyDir} ${yoyPct}% YoY` : ''}. Compare flat types, trends & Deal Scores.`;
        meta.canonical = `${SEO_BASE_URL}/hdb/${slug}`;
        meta.og_title = `${townDisplay} HDB Resale Prices — ${fmtPsf(avgPsm)} avg psf`;
        meta.og_description = `${txCount.toLocaleString()} recent HDB transactions in ${townDisplay}.${yoyDir ? ` Prices ${yoyDir} ${yoyPct}% YoY.` : ''}`;

        const faqs = [
          {
            '@type': 'Question',
            name: `What is the average HDB resale price in ${townDisplay}?`,
            acceptedAnswer: { '@type': 'Answer', text: `The average HDB resale price in ${townDisplay} is ${fmtPrice(avgPrice)} (${fmtPsf(avgPsm)}) based on ${txCount.toLocaleString()} transactions in the past 12 months.` },
          },
        ];

        for (const t of byType.slice(0, 3)) {
          const label = t.flat_type.charAt(0) + t.flat_type.slice(1).toLowerCase();
          faqs.push({
            '@type': 'Question',
            name: `What is the resale price of a ${label} flat in ${townDisplay}?`,
            acceptedAnswer: { '@type': 'Answer', text: `${label} flats in ${townDisplay} averaged ${fmtPrice(t.avg_price)} (${fmtPsf(t.avg_psm)}) over the last 12 months based on ${t.cnt} transactions.` },
          });
        }

        if (yoyDir && yoyPct > 0) {
          faqs.push({
            '@type': 'Question',
            name: `Are HDB resale prices in ${townDisplay} going up or down?`,
            acceptedAnswer: { '@type': 'Answer', text: `HDB resale prices in ${townDisplay} are ${yoyDir} ${yoyPct}% year-on-year based on average price per sqft comparing the past 12 months to the prior 12 months.` },
          });
        }

        meta.json_ld = JSON.stringify({
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'WebPage',
              name: `${townDisplay} HDB Resale Prices`,
              description: meta.description,
              url: meta.canonical,
              dateModified,
              breadcrumb: {
                '@type': 'BreadcrumbList',
                itemListElement: [
                  { '@type': 'ListItem', position: 1, name: 'Home', item: SEO_BASE_URL + '/' },
                  { '@type': 'ListItem', position: 2, name: `${townDisplay} HDB`, item: meta.canonical },
                ],
              },
            },
            { '@type': 'FAQPage', mainEntity: faqs },
          ],
        });

        // Flat-type rows link to the dedicated /hdb/<town>/<flat-type> page (programmatic SEO + crawl path)
        const typeRows = byType.map(t => {
          const label = t.flat_type.charAt(0) + t.flat_type.slice(1).toLowerCase();
          const ftSlug = FLAT_TYPE_SLUGS[t.flat_type];
          const nameCell = ftSlug
            ? `<a href="/hdb/${slug}/${ftSlug}" style="color:#3b82f6;text-decoration:none">${label}</a>`
            : label;
          return `
          <tr>
            <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb">${nameCell}</td>
            <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb;text-align:right">${fmtPrice(t.avg_price)}</td>
            <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb;text-align:right">${fmtPsf(t.avg_psm)}</td>
            <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb;text-align:right">${t.cnt}</td>
          </tr>`;
        }).join('');

        const otherTownLinks = otherTowns.map(t =>
          `<a href="/hdb/${townToSlug(t)}" style="color:#3b82f6;text-decoration:none;white-space:nowrap">${titleCase(t)}</a>`
        ).join(' &middot; ');

        // Cross-link to the private-property districts that overlap this town
        const relatedDistricts = (TOWN_TO_DISTRICTS[town] || [])
          .map(d => DISTRICT_LABELS[d] ? `<a href="/district/${d}" style="color:#3b82f6;text-decoration:none">${DISTRICT_LABELS[d]}</a>` : null)
          .filter(Boolean).join(' &middot; ');

        const townBtoLinks = townBtoProjects.map(p => {
          const status = launchStatus(p.application_start, p.application_end);
          const statusLabel = status === 'upcoming' ? 'Upcoming' : status === 'open' ? 'Applications Open' : 'Closed';
          const btoSlug = townToSlug(p.display_name || p.project);
          return `<a href="/bto/${btoSlug}" style="color:#3b82f6;text-decoration:none;display:block;padding:2px 0">${p.display_name} <span style="color:#9ca3af;font-size:0.8rem">(${p.launch_label.replace(/\s*\(upcoming\)\s*$/i, '')} &middot; ${statusLabel})</span></a>`;
        }).join('');

        meta.content_html = `<section id="seo-content" style="padding:2rem 1rem;margin-top:1rem;border-top:1px solid #e5e7eb">
  <h2 style="font-size:1.25rem;font-weight:700;margin-bottom:0.75rem">${townDisplay} HDB Resale Prices — Market Overview</h2>
  <p style="color:#4b5563;margin-bottom:1rem">
    Based on ${txCount.toLocaleString()} transactions in the last 12 months, the average HDB resale price in ${townDisplay} is <strong>${fmtPrice(avgPrice)}</strong> (${fmtPsf(avgPsm)}).${yoyDir && yoyPct > 0 ? ` Prices are <strong>${yoyDir} ${yoyPct}%</strong> year-on-year.` : ''}
  </p>
  ${byType.length > 0 ? `<h3 style="font-size:1rem;font-weight:600;margin-bottom:0.5rem">Resale Prices by Flat Type in ${townDisplay} (Last 12 Months)</h3>
  <table style="width:100%;border-collapse:collapse;font-size:0.9rem;margin-bottom:1.5rem">
    <thead><tr style="background:#f3f4f6">
      <th style="padding:6px 12px;text-align:left;border-bottom:2px solid #e5e7eb">Flat Type</th>
      <th style="padding:6px 12px;text-align:right;border-bottom:2px solid #e5e7eb">Avg Price</th>
      <th style="padding:6px 12px;text-align:right;border-bottom:2px solid #e5e7eb">Avg PSF</th>
      <th style="padding:6px 12px;text-align:right;border-bottom:2px solid #e5e7eb">Transactions</th>
    </tr></thead>
    <tbody>${typeRows}</tbody>
  </table>` : ''}
  ${townBtoLinks ? `<h3 style="font-size:1rem;font-weight:600;margin-bottom:0.5rem">New BTO Launches in ${townDisplay}</h3>
  <p style="font-size:0.9rem;line-height:1.9;margin-bottom:1.5rem">${townBtoLinks}</p>` : ''}
  ${relatedDistricts ? `<h3 style="font-size:1rem;font-weight:600;margin-bottom:0.5rem">Private Property Near ${townDisplay}</h3>
  <p style="font-size:0.9rem;line-height:1.9;margin-bottom:1.5rem">${relatedDistricts}</p>` : ''}
  <h3 style="font-size:1rem;font-weight:600;margin-bottom:0.5rem">Compare HDB Resale Prices in Other Towns</h3>
  <p style="font-size:0.875rem;line-height:2">${otherTownLinks}</p>
  ${faqsToHtml(faqs)}
  ${freshnessNote}
</section>`;
      }
    } else if (route.startsWith('/private/')) {
      const slug = route.replace('/private/', '');
      const project = slugToProject(slug);
      if (project && db) {
        const info = db.prepare(`
          SELECT project, street_name, district, market_segment, COUNT(*) as tx_count,
            ROUND(AVG(resale_price)) as avg_price, ROUND(AVG(price_per_sqm), 0) as avg_psm,
            MIN(resale_price) as min_price, MAX(resale_price) as max_price,
            MIN(month) as earliest_month, MAX(month) as latest_month
          FROM transactions WHERE dataset_source = 'URA_PRIVATE' AND project = ?
          GROUP BY project
        `).get(project);
        if (info) {
          const { street_name, district, market_segment } = projectStreets(project)[0];
          Object.assign(info, { street_name, district, market_segment });
          const typeRow = db.prepare(`
            SELECT flat_type FROM transactions WHERE dataset_source = 'URA_PRIVATE' AND project = ?
            GROUP BY flat_type ORDER BY COUNT(*) DESC LIMIT 1
          `).get(project);
          const primaryFlatType = typeRow?.flat_type;
          const isEC = primaryFlatType === 'EXECUTIVE CONDOMINIUM';

          // An EC can't be resold before its 5-year MOP, so a resale means MOP has passed. Building
          // takes 2+ years too, so a "resale" under 7 years into the lease (99 - 92) is a bad record.
          const firstResale = isEC ? db.prepare(`
            SELECT month, remaining_lease_years FROM transactions
            WHERE dataset_source = 'URA_PRIVATE' AND project = ? AND type_of_sale = '3'
              AND (remaining_lease_years IS NULL OR remaining_lease_years <= 92)
            ORDER BY month LIMIT 1
          `).get(project) : null;
          const isMOPReached = !!firstResale;
          // Neither is set for an EC that is sold out but still inside its MOP
          const isNewLaunch = isEC && !isMOPReached && !!db.prepare(`
            SELECT 1 FROM transactions
            WHERE dataset_source = 'URA_PRIVATE' AND project = ? AND type_of_sale = '1' AND month >= ? LIMIT 1
          `).get(project, monthsAgoStr(12));
          const mopYear = isMOPReached ? ecMopYear(firstResale) : null;

          const propertyLabel = isEC ? 'EC' : 'Condo';
          let titleTag = '';
          if (isNewLaunch) titleTag = ' | New EC Launch';
          else if (isMOPReached && mopYear) titleTag = ` | MOP ${mopYear}`;

          // Short project names gave 45–49 char titles (Bing flags < 50) — add the district.
          const baseTitle = `${info.project} ${propertyLabel} Resale Price${titleTag} — ${fmtPsf(info.avg_psm)}`;
          meta.title = `${baseTitle}${baseTitle.length < 45 ? `, District ${info.district}` : ''} | WorthIt`;
          const priceRange = info.min_price && info.max_price && info.min_price !== info.max_price
            ? `, ${fmtPrice(info.min_price)}–${fmtPrice(info.max_price)}` : '';
          meta.description = `${info.project} ${isEC ? 'EC' : 'condo'} resale prices, District ${info.district}${info.market_segment ? ` (${info.market_segment})` : ''}: ${info.tx_count.toLocaleString()} sales since ${info.earliest_month.substring(0, 4)}, avg ${fmtPrice(info.avg_price)} (${fmtPsf(info.avg_psm)})${priceRange}. URA history & trends.`;
          // The resolved project's own slug, not the requested one: partial and upper-case slugs resolve too
          meta.canonical = `${SEO_BASE_URL}/private/${townToSlug(info.project)}`;
          meta.og_title = `${info.project} — ${propertyLabel} Resale Prices Singapore`;
          meta.og_description = `${info.tx_count.toLocaleString()} transactions. Average ${fmtPrice(info.avg_price)} (${fmtPsf(info.avg_psm)}).`;

          const faqs = [
            {
              '@type': 'Question',
              name: `What is the resale price of ${info.project}?`,
              acceptedAnswer: { '@type': 'Answer', text: `${info.project} has averaged ${fmtPrice(info.avg_price)} (${fmtPsf(info.avg_psm)}) across ${info.tx_count.toLocaleString()} resale transactions in District ${info.district}, Singapore.` },
            },
          ];

          if (isNewLaunch) {
            faqs.push({
              '@type': 'Question',
              name: `Is ${info.project} a new EC launch?`,
              acceptedAnswer: { '@type': 'Answer', text: `Yes, ${info.project} is a new Executive Condominium (EC) launch in District ${info.district}. EC units are subject to a 5-year Minimum Occupation Period (MOP) before they can be sold on the open resale market.` },
            });
          } else if (isMOPReached) {
            faqs.push({
              '@type': 'Question',
              name: `Has ${info.project} EC reached its MOP?`,
              acceptedAnswer: { '@type': 'Answer', text: `Yes, ${info.project} is an Executive Condominium (EC) that has passed its 5-year Minimum Occupation Period (MOP)${mopYear ? ` around ${mopYear}` : ''}. Units are now available for open market resale, with ${info.tx_count.toLocaleString()} transactions on record.` },
            });
          }

          if (info.market_segment) {
            const regionName = info.market_segment === 'CCR' ? 'Core Central Region' : info.market_segment === 'RCR' ? 'Rest of Central Region' : 'Outside Central Region';
            faqs.push({
              '@type': 'Question',
              name: `Which region is ${info.project} in?`,
              acceptedAnswer: { '@type': 'Answer', text: `${info.project} is in the ${info.market_segment} (${regionName}), District ${info.district}, Singapore.` },
            });
          }

          meta.json_ld = JSON.stringify({
            '@context': 'https://schema.org',
            '@graph': [
              {
                '@type': 'WebPage',
                name: `${info.project} Resale Prices`,
                description: meta.description,
                url: meta.canonical,
                dateModified,
                breadcrumb: {
                  '@type': 'BreadcrumbList',
                  itemListElement: [
                    { '@type': 'ListItem', position: 1, name: 'Home', item: SEO_BASE_URL + '/' },
                    { '@type': 'ListItem', position: 2, name: `D${info.district}`, item: `${SEO_BASE_URL}/district/${info.district}` },
                    { '@type': 'ListItem', position: 3, name: info.project, item: meta.canonical },
                  ],
                },
                mainEntity: {
                  '@type': 'ResidentialProperty',
                  name: info.project,
                  address: { '@type': 'PostalAddress', streetAddress: info.street_name, addressLocality: 'Singapore' },
                },
              },
              { '@type': 'FAQPage', mainEntity: faqs },
            ],
          });

          const ecBadge = isNewLaunch || isMOPReached
            ? `<span style="display:inline-block;padding:2px 8px;background:${isNewLaunch ? '#f59e0b' : '#10b981'};color:white;border-radius:4px;font-size:0.75rem;font-weight:600;margin-left:8px">${isNewLaunch ? 'New EC Launch' : `MOP ${mopYear || 'Reached'}`}</span>`
            : '';

          meta.content_html = `<section id="seo-content" style="padding:2rem 1rem;margin-top:1rem;border-top:1px solid #e5e7eb">
  <h2 style="font-size:1.25rem;font-weight:700;margin-bottom:0.75rem">${info.project} — Resale Prices${ecBadge}</h2>
  <p style="color:#4b5563;margin-bottom:1rem">
    <strong>${info.project}</strong>${isEC ? ' Executive Condominium (EC)' : ''} in District ${info.district}${info.market_segment ? ` (${info.market_segment})` : ''}.
    ${info.tx_count.toLocaleString()} transactions recorded, averaging <strong>${fmtPrice(info.avg_price)}</strong> (${fmtPsf(info.avg_psm)}).
    ${isMOPReached && mopYear ? `MOP was reached around ${mopYear} — units are eligible for open market resale.` : ''}
    ${isNewLaunch ? 'New EC launch — units are in primary sale phase and subject to a 5-year MOP before open market resale.' : ''}
  </p>
  <p style="font-size:0.875rem;color:#6b7280">
    Data sourced from URA Singapore. <a href="/district/${info.district}" style="color:#3b82f6;text-decoration:none">View all projects in District ${info.district} &rarr;</a>
  </p>
  ${faqsToHtml(faqs)}
  ${freshnessNote}
</section>`;
        }
      }
    } else if (route.startsWith('/district/')) {
      const dCode = route.replace('/district/', '').padStart(2, '0');
      const label = DISTRICT_LABELS[dCode];
      if (label) {
        const topProjects = db ? db.prepare(`
          SELECT project, flat_type, COUNT(*) as tx_count, ROUND(AVG(price_per_sqm), 0) as avg_psm
          FROM transactions WHERE district = ? AND dataset_source = 'URA_PRIVATE' AND ${NOT_GENERIC_PROJECT}
          GROUP BY project ORDER BY tx_count DESC LIMIT 6
        `).all(dCode) : [];

        const distSummary = db ? db.prepare(`
          SELECT COUNT(*) as tx_count, ROUND(AVG(price_per_sqm), 0) as avg_psm
          FROM transactions WHERE district = ? AND dataset_source = 'URA_PRIVATE' AND month >= ?
        `).get(dCode, monthsAgoStr(12)) : null;

        const txCount = distSummary?.tx_count || 0;
        const avgPsm = distSummary?.avg_psm || 0;

        meta.title = `${label} — Private Property Resale Prices${avgPsm ? ` ${fmtPsf(avgPsm)} Avg` : ''} | WorthIt`;
        meta.description = `Private property resale prices in ${label}.${txCount > 0 ? ` ${txCount.toLocaleString()} sales in 12 months, avg ${fmtPsf(avgPsm)}.` : ''} Top projects, trends & URA data.`;
        meta.canonical = `${SEO_BASE_URL}/district/${dCode}`;
        meta.og_title = `${label} — Singapore Property Tracker`;
        meta.og_description = `Private property prices and transactions in ${label}.${avgPsm ? ` Avg ${fmtPsf(avgPsm)}.` : ''}`;

        const faqs = [];
        if (avgPsm && txCount > 0) {
          faqs.push({
            '@type': 'Question',
            name: `What is the average private property price in ${label}?`,
            acceptedAnswer: { '@type': 'Answer', text: `The average private property price in ${label} is ${fmtPsf(avgPsm)} based on ${txCount.toLocaleString()} transactions in the past 12 months.` },
          });
        }
        if (topProjects.length > 0) {
          const topNames = topProjects.slice(0, 3).map(p => p.project).join(', ');
          faqs.push({
            '@type': 'Question',
            name: `What are the top projects in ${label}?`,
            acceptedAnswer: { '@type': 'Answer', text: `The most actively transacted projects in ${label} include ${topNames}. Browse full price history and trends for each project on WorthIt.` },
          });
        }

        meta.json_ld = JSON.stringify({
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'WebPage',
              name: `${label} Property Prices`,
              description: meta.description,
              url: meta.canonical,
              dateModified,
              breadcrumb: {
                '@type': 'BreadcrumbList',
                itemListElement: [
                  { '@type': 'ListItem', position: 1, name: 'Home', item: SEO_BASE_URL + '/' },
                  { '@type': 'ListItem', position: 2, name: label, item: meta.canonical },
                ],
              },
            },
            ...(faqs.length > 0 ? [{ '@type': 'FAQPage', mainEntity: faqs }] : []),
          ],
        });

        // Cross-link to the HDB towns that overlap this district
        const relatedTownLinks = (DISTRICT_TO_TOWNS[dCode] || [])
          .map(t => `<a href="/hdb/${townToSlug(t)}" style="color:#3b82f6;text-decoration:none;white-space:nowrap">${titleCase(t)}</a>`)
          .join(' &middot; ');

        const projectRows = topProjects.map(p => {
          const isEC = p.flat_type === 'EXECUTIVE CONDOMINIUM';
          return `<tr>
            <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb">
              <a href="/private/${townToSlug(p.project)}" style="color:#3b82f6;text-decoration:none">${p.project}</a>${isEC ? '<span style="font-size:0.7rem;padding:1px 5px;background:#f3f4f6;border-radius:3px;margin-left:4px">EC</span>' : ''}
            </td>
            <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb;text-align:right">${fmtPsf(p.avg_psm)}</td>
            <td style="padding:6px 12px;border-bottom:1px solid #e5e7eb;text-align:right">${p.tx_count}</td>
          </tr>`;
        }).join('');

        meta.content_html = `<section id="seo-content" style="padding:2rem 1rem;margin-top:1rem;border-top:1px solid #e5e7eb">
  <h2 style="font-size:1.25rem;font-weight:700;margin-bottom:0.75rem">${label} — Private Property Overview</h2>
  ${txCount > 0 ? `<p style="color:#4b5563;margin-bottom:1rem">${txCount.toLocaleString()} transactions in the last 12 months with an average of <strong>${fmtPsf(avgPsm)}</strong>.</p>` : ''}
  ${topProjects.length > 0 ? `<h3 style="font-size:1rem;font-weight:600;margin-bottom:0.5rem">Top Projects in ${label}</h3>
  <table style="width:100%;border-collapse:collapse;font-size:0.9rem;margin-bottom:1.5rem">
    <thead><tr style="background:#f3f4f6">
      <th style="padding:6px 12px;text-align:left;border-bottom:2px solid #e5e7eb">Project</th>
      <th style="padding:6px 12px;text-align:right;border-bottom:2px solid #e5e7eb">Avg PSF</th>
      <th style="padding:6px 12px;text-align:right;border-bottom:2px solid #e5e7eb">Transactions</th>
    </tr></thead>
    <tbody>${projectRows}</tbody>
  </table>` : ''}
  ${relatedTownLinks ? `<h3 style="font-size:1rem;font-weight:600;margin-bottom:0.5rem">HDB Towns in ${label}</h3>
  <p style="font-size:0.9rem;line-height:1.9;margin-bottom:1.5rem">${relatedTownLinks}</p>` : ''}
  ${faqsToHtml(faqs)}
  ${freshnessNote}
</section>`;
      }
    }

    // Soft-404 guard: a deep route that didn't resolve to real data still has the default
    // homepage canonical. Tell crawlers not to index these junk URLs. Only when the DB is
    // available (never deindex valid pages while the DB is mid-refresh).
    const isDeepRoute = /^\/(hdb|private|district|postal|bto|compare)(\/|$)/.test(route);
    if (isDeepRoute && db && meta.canonical === SEO_BASE_URL + '/') {
      meta.robots = 'noindex, follow';
    }

    // ?head=1 — the SPA only needs title/description/canonical/robots after client-side
    // navigation (single source of truth for titles); skip the heavy bot-only payload.
    if (req.query.head) {
      delete meta.content_html;
      delete meta.json_ld;
    }

    res.json(meta);
  } catch (err) {
    console.error('Error in /api/seo/metadata:', err);
    res.status(500).json({ error: 'Failed to generate metadata' });
  }
});

// Standalone E-E-A-T content pages (extensionless URLs) — served on Cloudflare via the edge
// function in production; handled here for local dev and the Fly origin.
for (const page of ['about', 'methodology', 'data-sources']) {
  app.get(`/${page}`, (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', `${page}.html`));
  });
}

// Catch-all: serve index.html for SPA
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// Start server
if (require.main === module) {
  app.listen(PORT, () => {
    if (db) {
      const count = db.prepare('SELECT COUNT(*) as count FROM transactions').get().count;
      console.log(`\n🏠 WorthIt Server running at http://localhost:${PORT}`);
      console.log(`   Database has ${count.toLocaleString()} transactions\n`);
    } else {
      console.log(`\n🏠 WorthIt Server running at http://localhost:${PORT}`);
      console.log(`   ⚠️  No database — build it off-box (Refresh Data workflow or scripts/download_data.py) and upload to ${DB_PATH}\n`);
    }
  });
}

module.exports = { app, _test: { median, percentile, trendPct, compressStreetName, expandStreetName, haversineM, dealScore, computeStoreyFactor, monthsBetween, launchStatus, fmtPrice } };
