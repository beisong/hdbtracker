#!/usr/bin/env node
// Rebuild server/data/streets.json: the line of every named street, from OpenStreetMap.
//
//   node scripts/fetch-streets.js [saved-overpass-response.json]
//
// Run by hand every few months (new streets), then deploy the API. Overpass is a shared public
// server: one request per run, and if it answers 5xx, wait and try again later.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { streetKey, toXY, segmentDistance } = require('../server/streets');

const OUT = path.join(__dirname, '..', 'server', 'data', 'streets.json');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'server', 'db', 'resale.db');
const QUERY = '[out:json][timeout:170];area["ISO3166-1"="SG"][admin_level=2]->.sg;way(area.sg)[highway][name];out tags geom qt;';
// Not streets people live on. Kept only when one of our addresses uses the name and no real road has it.
const MINOR = new Set(['footway', 'path', 'steps', 'cycleway', 'track', 'corridor', 'bridleway', 'service',
  'proposed', 'construction', 'elevator', 'platform']);
const SIMPLIFY_M = 3;

/** Douglas–Peucker: drop points that sit within SIMPLIFY_M of the line without them */
function simplify(line) {
  if (line.length < 3) return line;
  const a = toXY(line[0]), b = toXY(line[line.length - 1]);
  let far = 0, at = 0;
  for (let i = 1; i < line.length - 1; i++) {
    const d = segmentDistance(...toXY(line[i]), a, b);
    if (d > far) { far = d; at = i; }
  }
  if (far <= SIMPLIFY_M) return [line[0], line[line.length - 1]];
  return [...simplify(line.slice(0, at + 1)).slice(0, -1), ...simplify(line.slice(at))];
}

async function main() {
  let data;
  if (process.argv[2]) {
    data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  } else {
    const resp = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST', headers: { 'User-Agent': 'street-lines/1.0' }, body: new URLSearchParams({ data: QUERY }),
    });
    if (!resp.ok) throw new Error(`Overpass answered ${resp.status} — wait a few minutes and retry`);
    data = await resp.json();
  }
  if (data.remark) throw new Error(`Overpass returned a partial result: ${data.remark}`);

  const db = new Database(DB_PATH, { readonly: true });
  const ours = new Set(db.prepare('SELECT street_name FROM hdb_block_coords UNION SELECT street_name FROM project_coords')
    .all().map(r => streetKey(r.street_name)));
  db.close();

  const byKey = new Map();
  for (const way of data.elements) {
    const name = way.tags.name;
    if (!way.geometry || /[<>"&]/.test(name)) continue; // anyone can edit OSM names, and we put them in HTML
    const key = streetKey(name);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, { names: {}, major: [], minor: [] });
    const s = byKey.get(key);
    s.names[name] = (s.names[name] || 0) + 1;
    s[MINOR.has(way.tags.highway) ? 'minor' : 'major'].push(
      simplify(way.geometry.map(p => [p.lat, p.lon])).map(p => p.map(v => +v.toFixed(5))));
  }

  const streets = {};
  for (const key of [...byKey.keys()].sort()) {
    const s = byKey.get(key);
    const lines = s.major.length ? s.major : ours.has(key) ? s.minor : [];
    if (!lines.length) continue;
    streets[Object.keys(s.names).sort((a, b) => s.names[b] - s.names[a])[0]] = lines;
  }
  const count = Object.keys(streets).length;
  if (count < 3000) throw new Error(`Only ${count} streets — refusing to overwrite ${OUT}`);

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const rows = Object.entries(streets).map(([name, lines]) => `${JSON.stringify(name)}:${JSON.stringify(lines)}`);
  fs.writeFileSync(OUT, `{"source":"© OpenStreetMap contributors, ODbL","as_of":${JSON.stringify(data.osm3s.timestamp_osm_base)},"streets":{\n${rows.join(',\n')}\n}}\n`);
  const missing = [...ours].filter(k => !byKey.has(k));
  console.log(`${count} streets, ${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB. ${missing.length} of our ${ours.size} streets have no line: ${missing.join(', ')}`);
}

main().catch(err => { console.error(err.message); process.exit(1); });
