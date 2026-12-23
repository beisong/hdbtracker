#!/usr/bin/env node
// Rebuild server/data/postcodes.json: Singapore postal codes with a position and address, from OpenStreetMap.
// The server uses it when OneMap is unavailable, and to name buildings OneMap lists by tenant.
//
//   node scripts/fetch-postcodes.js [saved-overpass-response.csv]
//
// Run by hand every few months, then deploy the API. One request per run; on a 5xx, try again later.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const OUT = path.join(__dirname, '..', 'server', 'data', 'postcodes.json');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'server', 'db', 'resale.db');
const QUERY = '[out:csv("addr:postcode","addr:housenumber","addr:street","addr:housename",name,building,::lat,::lon;false;"|")][timeout:90];area["ISO3166-1"="SG"][admin_level=2]->.sg;nwr(area.sg)["addr:postcode"];out center;';

const clean = s => (s && s.length <= 80 && !/[<>"&]/.test(s) ? s.trim() : ''); // anyone can edit OSM text
const median = v => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
const mostCommon = v => {
  const n = {};
  for (const x of v) if (x) n[x] = (n[x] || 0) + 1;
  return Object.keys(n).sort((a, b) => n[b] - n[a])[0] || '';
};
const only = v => { const u = [...new Set(v.filter(Boolean))]; return u.length === 1 ? u[0] : ''; };

async function main() {
  let csv;
  if (process.argv[2]) {
    csv = fs.readFileSync(process.argv[2], 'utf8');
  } else {
    const resp = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST', headers: { 'User-Agent': 'postal-codes/1.0' }, body: new URLSearchParams({ data: QUERY }),
    });
    if (!resp.ok) throw new Error(`Overpass answered ${resp.status} — wait a few minutes and retry`);
    csv = await resp.text();
  }

  const db = new Database(DB_PATH, { readonly: true });
  const hdb = new Set(db.prepare("SELECT postal FROM hdb_block_coords WHERE postal != ''").all().map(r => r.postal));
  db.close();

  const byCode = new Map();
  for (const line of csv.split('\n')) {
    const [code, number, street, house, name, building, lat, lng] = line.split('|');
    if (!/^\d{6}$/.test(code) || hdb.has(code) || !(+lat > 1.1 && +lat < 1.5 && +lng > 103.5 && +lng < 104.5)) continue;
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code).push({
      lat: +lat, lng: +lng,
      address: /^\d+[A-Z]{0,2}$/i.test(number) && clean(street) ? `${number} ${clean(street)}` : '',
      building: building ? clean(name) : '', house: clean(house),
    });
  }

  const rows = [...byCode.keys()].sort().map(code => {
    const v = byCode.get(code);
    // A shop's name is not the building's: take the only named building, else the only house name
    const title = only(v.map(x => x.building)) || only(v.map(x => x.house));
    const row = [+median(v.map(x => x.lat)).toFixed(5), +median(v.map(x => x.lng)).toFixed(5), mostCommon(v.map(x => x.address))];
    return `"${code}":${JSON.stringify(title ? [...row, title] : row)}`;
  });
  if (rows.length < 40000) throw new Error(`Only ${rows.length} codes — refusing to overwrite ${OUT}`);
  fs.writeFileSync(OUT, `{"source":"© OpenStreetMap contributors, ODbL","codes":{\n${rows.join(',\n')}\n}}\n`);
  console.log(`${rows.length} postal codes (HDB blocks are already in the database), ${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB`);
}

main().catch(err => { console.error(err.message); process.exit(1); });
