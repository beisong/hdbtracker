'use strict';
const request = require('../helpers/createApp.js');

describe('GET /api/area-overview', () => {
  it('returns 400 when town param is missing', async () => {
    const res = await request.get('/api/area-overview');
    expect(res.status).toBe(400);
  });

  it('returns 200 with correct shape for a valid town', async () => {
    const res = await request.get('/api/area-overview?town=BEDOK');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('prices_by_type');
    expect(res.body).toHaveProperty('town_summary');
    expect(res.body).toHaveProperty('price_percentiles');
    expect(res.body).toHaveProperty('price_trend');
    expect(res.body).toHaveProperty('trend_data');
    expect(res.body).toHaveProperty('recent_transactions');
    expect(res.body).toHaveProperty('distribution');
  });

  it('town_summary counts all 10 BEDOK fixture rows (within 12 months)', async () => {
    const res = await request.get('/api/area-overview?town=BEDOK');
    expect(res.body.town_summary.total_transactions_12m).toBe(22);
  });

  it('price_percentiles are ordered p10 ≤ p25 ≤ p50 ≤ p75 ≤ p90', async () => {
    const res = await request.get('/api/area-overview?town=BEDOK');
    const pp = res.body.price_percentiles;
    expect(pp.p10).toBeLessThanOrEqual(pp.p25);
    expect(pp.p25).toBeLessThanOrEqual(pp.p50);
    expect(pp.p50).toBeLessThanOrEqual(pp.p75);
    expect(pp.p75).toBeLessThanOrEqual(pp.p90);
  });

  it('town_summary returns true medians, not means (skewed CENTRAL AREA fixture)', async () => {
    const res = await request.get('/api/area-overview?town=CENTRAL+AREA');
    expect(res.status).toBe(200);
    const ts = res.body.town_summary;
    expect(ts.total_transactions_12m).toBe(5);
    expect(ts.median_price).toBe(320000); // mean would be 466000
    expect(ts.median_psm).toBe(4923);     // mean would be 6742
    expect(ts.median_price).toBe(res.body.price_percentiles.p50);
    expect(ts.min_price).toBe(300000);
    expect(ts.max_price).toBe(900000);
  });

  it('prices_by_type returns true per-flat-type medians, sorted by median_price', async () => {
    const res = await request.get('/api/area-overview?town=CENTRAL+AREA');
    const byType = Object.fromEntries(res.body.prices_by_type.map(p => [p.flat_type, p]));
    expect(byType['3 ROOM']).toMatchObject({ count: 4, median_price: 315000, median_psm: 4846 }); // mean 457500
    expect(byType['4 ROOM']).toMatchObject({ count: 1, median_price: 500000, median_psm: 5555 });
    expect(res.body.prices_by_type.map(p => p.flat_type)).toEqual(['3 ROOM', '4 ROOM']);
  });

  it('flat_type filter returns only 3 ROOM results', async () => {
    const res = await request.get('/api/area-overview?town=BEDOK&flat_type=3+ROOM');
    expect(res.status).toBe(200);
    const types = res.body.prices_by_type.map(p => p.flat_type);
    expect(types).toContain('3 ROOM');
    expect(types).not.toContain('4 ROOM');
  });

  it('multi-select flat_type returns both 3 ROOM and 4 ROOM', async () => {
    const res = await request.get('/api/area-overview?town=BEDOK&flat_type=3+ROOM,4+ROOM');
    expect(res.status).toBe(200);
    const types = res.body.prices_by_type.map(p => p.flat_type);
    expect(types).toContain('3 ROOM');
    expect(types).toContain('4 ROOM');
  });

  it('nonexistent town returns 200 with empty/zero summary', async () => {
    const res = await request.get('/api/area-overview?town=NONEXISTENT');
    expect(res.status).toBe(200);
    expect(res.body.town_summary.total_transactions_12m).toBe(0);
    expect(res.body.recent_transactions).toHaveLength(0);
  });

  it('trend_data is sorted by month ascending', async () => {
    const res = await request.get('/api/area-overview?town=BEDOK');
    const months = res.body.trend_data.map(d => d.month);
    for (let i = 1; i < months.length; i++) {
      expect(months[i] >= months[i - 1]).toBe(true);
    }
  });

  it('returns data for lowercase town input', async () => {
    const res = await request.get('/api/area-overview?town=bedok');
    expect(res.status).toBe(200);
    expect(res.body.town).toBe('BEDOK');
  });

  // Contract: charts.js reads d.avg_psm from trend_data — if this field is renamed the chart breaks silently.
  it('trend_data entries have avg_psm field', async () => {
    const res = await request.get('/api/area-overview?town=BEDOK');
    expect(res.body.trend_data.length).toBeGreaterThan(0);
    for (const entry of res.body.trend_data) {
      expect(entry).toHaveProperty('avg_psm');
      expect(typeof entry.avg_psm).toBe('number');
    }
  });

  // Contract: dual-line trend chart requires private_trend_data to be an array (can be empty).
  it('returns private_trend_data as an array', async () => {
    const res = await request.get('/api/area-overview?town=BEDOK');
    expect(res.body).toHaveProperty('private_trend_data');
    expect(Array.isArray(res.body.private_trend_data)).toBe(true);
  });

  // Contract: $/sqft stat card reads prices_by_type[*].median_psm.
  it('prices_by_type entries have median_psm field', async () => {
    const res = await request.get('/api/area-overview?town=BEDOK');
    expect(res.body.prices_by_type.length).toBeGreaterThan(0);
    for (const entry of res.body.prices_by_type) {
      expect(entry).toHaveProperty('median_psm');
    }
  });

  // Street filter path — fallback when no lat/lng is available (e.g. server-side resolve).
  it('street filter returns only transactions for that street', async () => {
    const res = await request.get('/api/area-overview?town=BEDOK&street=BEDOK+NORTH+ST+1');
    expect(res.status).toBe(200);
    expect(res.body.street_filtered).toBe(true);
    // Fixture: BEDOK NORTH ST 1 has only 3 ROOM (not 4 ROOM)
    const types = res.body.prices_by_type.map(t => t.flat_type);
    expect(types).toContain('3 ROOM');
    expect(types).not.toContain('4 ROOM');
  });

  // Distance-based filter — lat/lng postal code path using hdb_block_coords
  it('lat/lng filter returns only nearby blocks (not distant ones on same town)', async () => {
    // Fixture: BEDOK NORTH ST 1 blocks are at ~1.325, 103.930
    //          BEDOK SOUTH AVE 1 blocks are at ~1.310, 103.920 (~2km away)
    const res = await request.get('/api/area-overview?town=BEDOK&lat=1.3251&lng=103.9301');
    expect(res.status).toBe(200);
    expect(res.body.street_filtered).toBe(true);
    // Should only include BEDOK NORTH ST 1 (3 ROOM), not BEDOK SOUTH AVE 1 (4 ROOM)
    const types = res.body.prices_by_type.map(t => t.flat_type);
    expect(types).toContain('3 ROOM');
    expect(types).not.toContain('4 ROOM');
  });

  describe('a postal search beside a town border', () => {
    // SELEGIE RD 1 is in CENTRAL AREA; two TOA PAYOH blocks are a few streets away
    const near = 'town=CENTRAL%20AREA&lat=1.333&lng=103.849';

    it('includes the blocks across the border, like /api/nearby-hdb', async () => {
      const { body } = await request.get(`/api/area-overview?${near}`);
      const nearby = await request.get('/api/nearby-hdb?lat=1.333&lng=103.849');
      const blocks = txs => [...new Set(txs.map(t => `${t.town} ${t.block}`))].sort();
      expect(blocks(body.recent_transactions)).toEqual(['CENTRAL AREA 1', 'TOA PAYOH 10', 'TOA PAYOH 30']);
      expect(blocks(body.recent_transactions)).toEqual(blocks(nearby.body.transactions));
      expect(body.recent_transactions.every(t => t.lat && t.lng)).toBe(true);
      expect(body.town_summary.total_transactions_12m).toBe(3);
      expect(body.town_summary.median_price).toBe(300000); // 270k, 300k, 400k
      expect(body.price_percentiles.p50).toBe(300000);
      expect(body.prices_by_type.map(t => [t.flat_type, t.count])).toEqual([['3 ROOM', 2], ['4 ROOM', 1]]);
    });

    it('keeps the room filter, and the trend of the same blocks as its prices', async () => {
      const { body } = await request.get(`/api/area-overview?${near}`);
      expect(body.town).toBe('CENTRAL AREA');
      expect(body.trend_data.reduce((n, m) => n + m.count, 0)).toBe(3); // the 3 sales above, not the town's 5
      const filtered = await request.get(`/api/area-overview?${near}&flat_type=4%20ROOM`);
      expect(filtered.body.recent_transactions.map(t => t.block)).toEqual(['30']);
    });
  });

  describe('a postal search: every figure covers the same 500m circle', () => {
    it('works out the trend from the nearby blocks, not the whole town', async () => {
      // BEDOK NORTH ST 1: 17 3-room sales; the town also has 5 4-room sales on BEDOK SOUTH AVE 1, ~2km away
      const { body } = await request.get('/api/area-overview?town=BEDOK&lat=1.3251&lng=103.9301');
      expect(body.trend_data.reduce((n, m) => n + m.count, 0)).toBe(17);
    });

    it('names the most popular type of the nearby blocks, not the whole town', async () => {
      // Beside BEDOK SOUTH AVE 1, where only 4-room flats sold; across the town 3-room leads 17 to 5
      const { body } = await request.get('/api/area-overview?town=BEDOK&lat=1.3101&lng=103.9201');
      expect(body.prices_by_type.map(t => t.flat_type)).toEqual(['4 ROOM']);
      expect(body.town_summary.most_popular_type).toBe('4 ROOM');
    });
  });

  describe('map marker completeness (distance path)', () => {
    // Fixture: blocks 100/200/500/700/900 BEDOK NORTH ST 1 within ~100m of this point
    const NEAR = 'town=BEDOK&lat=1.3251&lng=103.9301';

    it('attaches lat/lng to every distance-filtered transaction', async () => {
      const res = await request.get(`/api/area-overview?${NEAR}`);
      expect(res.status).toBe(200);
      expect(res.body.recent_transactions.length).toBeGreaterThan(0);
      for (const tx of res.body.recent_transactions) {
        expect(typeof tx.lat).toBe('number');
        expect(typeof tx.lng).toBe('number');
      }
    });

    it('guarantees every nearby block with resale history appears', async () => {
      const res = await request.get(`/api/area-overview?${NEAR}`);
      const blocks = new Set(res.body.recent_transactions.map(tx => tx.block));
      for (const b of ['100', '200', '500', '700', '900']) {
        expect(blocks.has(b), `block ${b} missing from recent_transactions`).toBe(true);
      }
    });

    it('caps each block at 3 latest transactions', async () => {
      // Block 100 has 5 fixture transactions — only 3 newest should return
      const res = await request.get(`/api/area-overview?${NEAR}`);
      const perBlock = {};
      for (const tx of res.body.recent_transactions) {
        perBlock[tx.block] = (perBlock[tx.block] || 0) + 1;
      }
      expect(perBlock['100']).toBe(3);
      for (const count of Object.values(perBlock)) {
        expect(count).toBeLessThanOrEqual(3);
      }
    });

    it('attaches coords on town-wide searches for blocks known to hdb_block_coords', async () => {
      const res = await request.get('/api/area-overview?town=BEDOK');
      const known = res.body.recent_transactions.find(tx => tx.block === '100' && tx.street_name === 'BEDOK NORTH ST 1');
      expect(known).toBeTruthy();
      expect(known.lat).toBeCloseTo(1.3250, 3);
      expect(known.lng).toBeCloseTo(103.9300, 3);
    });
  });
});
