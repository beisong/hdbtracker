'use strict';
const request = require('../helpers/createApp.js');

// Point near the Toa Payoh fixture blocks; a CENTRAL AREA block sits beside them
const TOA_PAYOH = 'lat=1.3345&lng=103.8490';

describe('GET /api/area-overview?lat=&lng= (no town)', () => {
  it('returns HDB sales within 800m across town boundaries', async () => {
    const res = await request.get(`/api/area-overview?${TOA_PAYOH}`);
    expect(res.status).toBe(200);
    expect(res.body.town).toBeNull();
    expect(res.body.radius_m).toBe(800);
    const txs = res.body.recent_transactions;
    expect(new Set(txs.map(t => t.town))).toEqual(new Set(['TOA PAYOH', 'CENTRAL AREA']));
    // Only blocks with coords inside the radius — not the rest of either town
    expect(new Set(txs.map(t => t.block))).toEqual(new Set(['10', '30', '1']));
    expect(txs.every(t => t.lat && t.lng)).toBe(true);
  });

  it('limits medians and the trend to the radius', async () => {
    const res = await request.get(`/api/area-overview?${TOA_PAYOH}&flat_type=3 ROOM`);
    expect(res.body.prices_by_type.map(p => p.flat_type)).toEqual(['3 ROOM']);
    // Blocks 10 (270k) and 1 (300k); the 2024-06 sale may fall outside the 12-month median window
    expect(res.body.town_summary.max_price).toBe(300000);
    expect(res.body.trend_data.reduce((n, m) => n + m.count, 0)).toBe(2);
  });

  it('uses the exact 800m radius', async () => {
    // Block 100 is at 1.3250, 103.9300; 0.0070° ≈ 778m, 0.0074° ≈ 823m due south
    const inside = await request.get('/api/area-overview?lat=1.3180&lng=103.9300');
    const outside = await request.get('/api/area-overview?lat=1.3176&lng=103.9300');
    expect(inside.body.recent_transactions.map(t => t.block)).toContain('100');
    expect(outside.body.recent_transactions.map(t => t.block)).not.toContain('100');
  });

  it('is empty, not a whole town, when no block is nearby', async () => {
    const res = await request.get('/api/area-overview?lat=1.3521&lng=103.8198');
    expect(res.status).toBe(200);
    expect(res.body.street_filtered).toBe(false);
    expect(res.body.recent_transactions).toEqual([]);
    expect(res.body.trend_data).toEqual([]);
    expect(res.body.town_summary.total_transactions_12m).toBe(0);
  });

  it('rejects missing or non-Singapore coordinates', async () => {
    for (const q of ['', 'lat=1.33', 'lat=51.5&lng=-0.1', 'lat=abc&lng=def']) {
      expect((await request.get(`/api/area-overview?${q}`)).status).toBe(400);
    }
  });

  it('leaves town searches alone: town wins and no radius is reported', async () => {
    const res = await request.get('/api/area-overview?town=BEDOK');
    expect(res.body.town).toBe('BEDOK');
    expect(res.body).not.toHaveProperty('radius_m');
  });
});

describe('GET /api/private/district-overview?lat=&lng=', () => {
  it('returns only private sales within 800m, with no HDB data', async () => {
    const res = await request.get('/api/private/district-overview?lat=1.3521&lng=103.8198');
    expect(res.body.found).toBe(true);
    expect(res.body.top_projects.map(p => p.project)).toEqual(['SKY HABITAT']);
    expect(new Set(res.body.recent_transactions.map(t => t.project))).toEqual(new Set(['SKY HABITAT']));
    expect(res.body.project_coords).toHaveLength(1);
    expect(res.body.hdb_trend_data).toEqual([]);
  });

  it('uses the exact 800m radius', async () => {
    // SKY HABITAT is at 1.3521, 103.8198; 778m and 823m due south
    const at = lat => request.get(`/api/private/district-overview?lat=${lat}&lng=103.8198`);
    expect((await at(1.3451)).body.found).toBe(true);
    expect((await at(1.3447)).body.found).toBe(false);
  });

  it('keeps generic landed sales in the list but out of top projects', async () => {
    const res = await request.get('/api/private/district-overview?lat=1.3300&lng=103.9430');
    expect(res.body.summary.total_transactions).toBe(2);
    expect(res.body.top_projects).toEqual([]);
  });

  it('found:false when nothing is nearby; 400 outside Singapore', async () => {
    expect((await request.get('/api/private/district-overview?lat=1.2490&lng=103.8300')).body.found).toBe(false);
    expect((await request.get('/api/private/district-overview?lat=51.5&lng=-0.1')).status).toBe(400);
  });
});

describe('MRT routing', () => {
  it('/mrt/ metadata is titled and noindex, and absent from the sitemap', async () => {
    const res = await request.get('/api/seo/metadata?route=/mrt/ang-mo-kio');
    expect(res.body.title).toContain('Ang Mo Kio MRT');
    expect(res.body.canonical).toMatch(/\/mrt\/ang-mo-kio$/);
    expect(res.body.robots).toBe('noindex, follow');
    expect(JSON.stringify((await request.get('/api/seo/sitemap')).body)).not.toContain('/mrt/');
  });

  it('a bare name still resolves to the town', async () => {
    expect((await request.get('/api/resolve?q=bedok')).body.town).toBe('BEDOK');
  });
});
