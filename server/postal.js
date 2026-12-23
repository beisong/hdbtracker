// Postal code → building address. OneMap first (complete, needs a login), then our saved OpenStreetMap
// list (server/data/postcodes.json, ~60% of codes) for when OneMap is unavailable.
const fs = require('fs');
const path = require('path');

const ONEMAP = 'https://www.onemap.gov.sg/api';
const TIMEOUT_MS = 5000;
const LOGIN_RETRY_MS = 60_000;   // after a failed login, don't ask again for a minute
const CACHE_MAX = 5000;

class Unavailable extends Error {}

let token = null;          // { value, expires (ms) }
let loggingIn = null;      // shared by concurrent lookups
let loginFailedAt = 0;
const cache = new Map();   // postal → address (found codes only)

async function login() {
  const { ONEMAP_EMAIL: email, ONEMAP_EMAIL_PASSWORD: password } = process.env;
  if (!email || !password) throw new Unavailable('ONEMAP_EMAIL / ONEMAP_EMAIL_PASSWORD are not set');
  if (Date.now() - loginFailedAt < LOGIN_RETRY_MS) throw new Unavailable('OneMap login failed recently');
  try {
    const resp = await fetch(`${ONEMAP}/auth/post/getToken`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!data.access_token) throw new Error('no token in the reply');
    // Tokens last 3 days; renew an hour early
    token = { value: data.access_token, expires: (Number(data.expiry_timestamp) * 1000 || Date.now() + 86_400_000) - 3_600_000 };
  } catch (err) {
    loginFailedAt = Date.now();
    throw new Unavailable(`OneMap login failed: ${err.message}`);
  }
}

async function searchOneMap(postal, retried = false) {
  if (!token || token.expires < Date.now()) await (loggingIn ??= login().finally(() => { loggingIn = null; }));
  const used = token.value;
  let resp;
  try {
    resp = await fetch(`${ONEMAP}/common/elastic/search?searchVal=${postal}&returnGeom=Y&getAddrDetails=Y&pageNum=1`, {
      headers: { Authorization: used }, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (!Array.isArray(data.results)) throw new Error('unexpected reply');
      return data.results.filter(r => r.POSTAL === postal);
    }
  } catch (err) {
    throw new Unavailable(`OneMap search failed: ${err.message}`);
  }
  if (resp.status === 401 && !retried) {
    if (token?.value === used) token = null; // expired early: log in again once
    return searchOneMap(postal, true);
  }
  throw new Unavailable(`OneMap search failed: HTTP ${resp.status}`);
}

let savedList = null;
/** Saved entry { lat, lng, address, building } or null */
function savedAddress(postal) {
  if (!savedList) {
    const file = process.env.POSTCODES_PATH || path.join(__dirname, 'data', 'postcodes.json');
    try { savedList = JSON.parse(fs.readFileSync(file, 'utf8')).codes; }
    catch (err) { console.warn(`⚠️  Saved postal codes not loaded: ${err.message}`); savedList = {}; }
  }
  const row = Object.hasOwn(savedList, postal) ? savedList[postal] : null;
  return row && { lat: row[0], lng: row[1], address: row[2] || null, building: row[3] || null };
}

const known = v => (v && v !== 'NIL' && v !== 'null' ? String(v).replace(/[<>"]/g, '').trim() : '');
// "10 BAYFRONT AVENUE" → "10 Bayfront Avenue"; small words stay small except at the start
const nice = s => s.toLowerCase().replace(/(^|[\s(\-/@.])([a-z])/g, (m, a, b) => a + b.toUpperCase())
  .replace(/ (And|Of|The|At|For|In) /g, w => w.toLowerCase());

/**
 * { address, building, buildings, lat, lng } for a real postal code, null when OneMap says there is none.
 * Throws Unavailable when OneMap can't answer and the code isn't in the saved list either.
 * building: one name to show; OneMap lists every tenant, so several names → the saved list's, or none.
 */
async function lookupPostal(postal) {
  if (cache.has(postal)) return cache.get(postal);
  const saved = savedAddress(postal);
  let results;
  try {
    results = await searchOneMap(postal);
  } catch (err) {
    console.error(`[postal] ${err.message}`);
    if (!saved) throw err;
    return { ...saved, address: saved.address || `Singapore ${postal}`, buildings: saved.building ? [saved.building] : [] };
  }
  const first = results.find(r => parseFloat(r.LATITUDE) && parseFloat(r.LONGITUDE));
  if (!first) return null;
  const buildings = [...new Set(results.map(r => known(r.BUILDING)).filter(Boolean))];
  const found = {
    address: nice([known(first.BLK_NO), known(first.ROAD_NAME)].filter(Boolean).join(' ')) || `Singapore ${postal}`,
    building: buildings.length === 1 ? nice(buildings[0]) : saved?.building ?? null,
    buildings,
    lat: parseFloat(first.LATITUDE),
    lng: parseFloat(first.LONGITUDE),
  };
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(postal, found);
  return found;
}

/** Tests only: forget the token, cache and saved list */
function reset() { token = null; loggingIn = null; loginFailedAt = 0; cache.clear(); savedList = null; }

module.exports = { lookupPostal, Unavailable, _test: { reset, nice } };
