// Street lines (server/data/streets.json) and distance-to-street maths for the street search.
// Shared by server/index.js and scripts/fetch-streets.js so both spell a street the same way.

// HDB abbreviates street names, URA and OpenStreetMap write them in full
const WORDS = {
  ST: 'STREET', AVE: 'AVENUE', RD: 'ROAD', DR: 'DRIVE', CRES: 'CRESCENT', CRT: 'COURT', CT: 'COURT',
  PL: 'PLACE', TER: 'TERRACE', TERR: 'TERRACE', LOR: 'LORONG', BT: 'BUKIT', KG: 'KAMPONG', JLN: 'JALAN',
  UPP: 'UPPER', CTRL: 'CENTRAL', PK: 'PARK', SQ: 'SQUARE', GDN: 'GARDEN', GDNS: 'GARDENS', HTS: 'HEIGHTS',
  CL: 'CLOSE', NTH: 'NORTH', STH: 'SOUTH', TG: 'TANJONG', MT: 'MOUNT', FWY: 'FARMWAY', MKT: 'MARKET',
  BLVD: 'BOULEVARD', "C'WEALTH": 'COMMONWEALTH',
  STR: 'STREET', AV: 'AVENUE', LRG: 'LORONG', // typed by people, not used in our data
};
// "ST34", "AVENUE7": a street word typed straight onto its number
const JOINED = new RegExp(`\\b(${[...new Set([...Object.keys(WORDS), ...Object.values(WORDS)])].join('|')})(?=\\d)`, 'g');

/** One spelling per street: "TAMPINES ST 34", "tampines-street-34" → "TAMPINES STREET 34" */
function streetKey(name) {
  return String(name).toUpperCase().replace(/’/g, "'").replace(/[^A-Z0-9']+/g, ' ').replace(JOINED, '$1 ').trim().split(' ')
    .map((w, i) => (w === 'ST' && i === 0 ? 'SAINT' : Object.hasOwn(WORDS, w) ? WORDS[w] : w))
    .join(' ').replace(/'/g, '');
}

const streetSlug = key => key.toLowerCase().replace(/ /g, '-');

// Flat-earth metres: under 0.1% off anywhere in Singapore
const M_PER_LAT = 111195;
const M_PER_LNG = M_PER_LAT * Math.cos(1.35 * Math.PI / 180);
const toXY = ([lat, lng]) => [lng * M_PER_LNG, lat * M_PER_LAT];

function segmentDistance(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

/** lines ([[lat, lng], …] each) → distance function in metres, Infinity when clearly beyond maxM */
function distanceToLines(lines, maxM) {
  const segments = [];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const line of lines) {
    const pts = line.map(toXY);
    for (const [x, y] of pts) {
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    if (pts.length === 1) segments.push([pts[0], pts[0]]);
    for (let i = 1; i < pts.length; i++) segments.push([pts[i - 1], pts[i]]);
  }
  return (lat, lng) => {
    const [x, y] = toXY([lat, lng]);
    if (x < x0 - maxM || x > x1 + maxM || y < y0 - maxM || y > y1 + maxM) return Infinity;
    let best = Infinity;
    for (const [a, b] of segments) best = Math.min(best, segmentDistance(x, y, a, b));
    return best;
  };
}

/** Points every ~stepM along the lines, so a share of points is a share of length */
function samplePoints(lines, stepM = 20) {
  const out = [];
  for (const line of lines) {
    if (line.length === 1) out.push(line[0]);
    for (let i = 1; i < line.length; i++) {
      const [a, b] = [line[i - 1], line[i]];
      const [ax, ay] = toXY(a), [bx, by] = toXY(b);
      const n = Math.max(1, Math.round(Math.hypot(bx - ax, by - ay) / stepM));
      for (let k = 0; k < n; k++) {
        const t = (k + 0.5) / n;
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      }
    }
  }
  return out;
}

module.exports = { streetKey, streetSlug, toXY, segmentDistance, distanceToLines, samplePoints };
