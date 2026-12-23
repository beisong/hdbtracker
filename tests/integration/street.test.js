'use strict';
const request = require('../helpers/createApp.js');

const hdb = q => request.get(`/api/area-overview?near_street=${encodeURIComponent(q)}`);
const priv = (q, extra = '') => request.get(`/api/private/district-overview?near_street=${encodeURIComponent(q)}${extra}`);
const names = async q => (await request.get(`/api/streets?q=${encodeURIComponent(q)}`)).body.streets.map(s => s.name);

describe('HDB sales near a street', () => {
  it('measures 300m from the nearest point of a bent street, not from its middle', async () => {
    // Block 100 is 278m from the bend but ~355m from the street's midpoint; block 200 is 300.1m away
    const res = await hdb('bent-street');
    expect(res.status).toBe(200);
    expect(res.body.radius_m).toBe(300);
    expect(res.body.near_street).toMatchObject({ name: 'Bent Street', slug: 'bent-street' });
    expect(res.body.near_street.lines[0]).toHaveLength(3);
    expect(new Set(res.body.recent_transactions.map(t => t.block))).toEqual(new Set(['100']));
  });

  it('lists the latest 3 sales per block but counts every sale in the figures', async () => {
    const res = await hdb('bent-street');
    expect(res.body.recent_transactions.map(t => t.month)).toEqual(['2025-04', '2025-02', '2024-11']);
    expect(res.body.town_summary.total_transactions_12m).toBe(5);
  });

  it('measures from its own addresses when a street has no line, and leaves out blocks without sales', async () => {
    const res = await hdb('selegie rd');
    expect(res.body.near_street).toEqual({ name: 'Selegie Road', slug: 'selegie-road', lines: [] });
    expect(new Set(res.body.recent_transactions.map(t => t.block))).toEqual(new Set(['1', '10', '30']));
    expect((await hdb('bedok north st 1')).body.recent_transactions.map(t => t.block)).not.toContain('950');
  });

  it('is empty when nothing is nearby; 404 for an unknown street; 400 for bad input', async () => {
    const res = await hdb('Empty Lane');
    expect(res.body.street_filtered).toBe(false);
    expect(res.body.recent_transactions).toEqual([]);
    for (const call of [hdb, priv]) {
      expect((await call('nowhere')).status).toBe(404);
      expect((await call('x'.repeat(201))).status).toBe(400);
    }
    expect((await request.get('/api/area-overview?near_street=a&near_street=b')).status).toBe(400);
  });
});

describe('private sales near a street', () => {
  it('counts a landed street when at least half of it is in range, wherever its pin is', async () => {
    // Kew Crescent's pin is near but most of the street is not; Jalan Chempaka Kuning is the reverse
    const res = await priv('Kew Drive');
    expect(res.body.recent_transactions.map(t => t.street_name)).toEqual(['JALAN CHEMPAKA KUNING']);
  });

  it('always includes landed homes on the searched street', async () => {
    expect((await priv('kew cres')).body.recent_transactions.map(t => t.street_name)).toContain('KEW CRESCENT');
  });

  it('lists a condo whose last sale is older than 12 months, without 12-month figures', async () => {
    const res = await priv('old grove rd');
    expect(res.body.found).toBe(false);
    expect(res.body.recent_transactions.map(t => t.project)).toEqual(['OLD GROVE']);
    expect(res.body.project_coords).toHaveLength(1);
  });

  it('picks the latest 3 within the chosen room size', async () => {
    const all = (await priv('bishan street 21')).body.recent_transactions;
    expect(all).toHaveLength(3);
    const fourRoom = (await priv('bishan street 21', '&flat_type=4 ROOM')).body.recent_transactions;
    expect(fourRoom.map(t => t.floor_area_sqm)).toEqual([100, 100]);
  });
});

describe('street names', () => {
  it('understands abbreviations and slugs, and never confuses Street 1 with Street 11', async () => {
    for (const q of ['bedok nth st 1', 'bedok north st1', 'Bedok North Street1', 'bedok north str 1', 'Bedok North Street 1', 'bedok-north-street-1']) {
      expect((await hdb(q)).body.near_street.name).toBe('Bedok North Street 1');
    }
    const res = await request.get('/api/streets?q=bedok north st 1');
    expect(res.body.streets).toEqual([
      { name: 'Bedok North Street 1', slug: 'bedok-north-street-1', exact: true },
      { name: 'Bedok North Street 11', slug: 'bedok-north-street-11', exact: false },
    ]);
  });

  it('suggests by the start of any word; nothing for short or odd input', async () => {
    expect(await names('chempaka')).toEqual(['Jalan Chempaka Kuning']);
    expect(await names('jln chem')).toEqual(['Jalan Chempaka Kuning']);
    for (const q of ['ke', '!!!', 'constructor', 'empaka']) expect(await names(q)).toEqual([]);
  });

  it('/street/ metadata is titled and noindex, and absent from the sitemap', async () => {
    const res = await request.get('/api/seo/metadata?route=/street/tampines-street-34');
    expect(res.body.title).toContain('Tampines Street 34');
    expect(res.body.canonical).toMatch(/\/street\/tampines-street-34$/);
    expect(res.body.robots).toBe('noindex, follow');
    expect(JSON.stringify((await request.get('/api/seo/sitemap')).body)).not.toContain('/street/');
  });
});
