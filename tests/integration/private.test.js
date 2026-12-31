'use strict';
const request = require('../helpers/createApp.js');

describe('GET /api/private/projects', () => {
  it('returns empty array when q is missing', async () => {
    const res = await request.get('/api/private/projects');
    expect(res.status).toBe(200);
    expect(res.body.projects).toHaveLength(0);
  });

  it('returns matching projects for query "SKY"', async () => {
    const res = await request.get('/api/private/projects?q=SKY');
    expect(res.status).toBe(200);
    const names = res.body.projects.map(p => p.project);
    expect(names).toContain('SKY HABITAT');
  });

  it('returns matching projects for partial lowercase query "canopy"', async () => {
    const res = await request.get('/api/private/projects?q=canopy');
    expect(res.status).toBe(200);
    const names = res.body.projects.map(p => p.project);
    expect(names).toContain('THE CANOPY');
  });

  it('returns empty array for unmatched query', async () => {
    const res = await request.get('/api/private/projects?q=NONEXISTENT');
    expect(res.status).toBe(200);
    expect(res.body.projects).toHaveLength(0);
  });
});

describe('GET /api/private/project-overview', () => {
  it('returns 400 when project param is missing', async () => {
    const res = await request.get('/api/private/project-overview');
    expect(res.status).toBe(400);
  });

  it('returns 200 with correct shape for SKY HABITAT', async () => {
    const res = await request.get('/api/private/project-overview?project=SKY+HABITAT');
    expect(res.status).toBe(200);
    expect(res.body.found).toBe(true);
    expect(res.body).toHaveProperty('project');
    expect(res.body).toHaveProperty('prices_by_type');
    expect(res.body).toHaveProperty('price_trend');
    expect(res.body).toHaveProperty('trend_data');
    expect(res.body).toHaveProperty('recent_transactions');
    expect(res.body).toHaveProperty('price_percentiles');
  });

  it('returns found=false for unknown project', async () => {
    const res = await request.get('/api/private/project-overview?project=NO+SUCH+PROJECT');
    expect(res.status).toBe(200);
    expect(res.body.found).toBe(false);
  });

  it('returns correct transaction count for SKY HABITAT', async () => {
    const res = await request.get('/api/private/project-overview?project=SKY+HABITAT');
    expect(res.body.recent_transactions.length).toBe(8);
  });

  // Contract: charts.js reads d.avg_psm from trend_data — silent if missing.
  it('trend_data entries have avg_psm field', async () => {
    const res = await request.get('/api/private/project-overview?project=SKY+HABITAT');
    expect(res.body.trend_data.length).toBeGreaterThan(0);
    for (const entry of res.body.trend_data) {
      expect(entry).toHaveProperty('avg_psm');
      expect(typeof entry.avg_psm).toBe('number');
    }
  });

  it('places a project on two streets at its main one, and the other sales on their own street', async () => {
    const { body } = await request.get('/api/private/project-overview').query({ project: 'TWIN COURT' });
    expect(body.project).toMatchObject({ street_name: 'ZETA ROAD', district: '26' }); // the other street is in D17
    expect(body.street_positions).toEqual([{ lat: 1.39, lng: 103.83 }, { lat: 1.385, lng: 103.825 }]);
    expect(body.coordinates).toEqual({ lat: 1.39, lng: 103.83 });
    const spots = body.recent_transactions.map(t => [t.street_name, t.lat, t.lng]);
    const zeta = ['ZETA ROAD', 1.39, 103.83];
    expect(spots).toEqual([['ALPHA LANE', 1.385, 103.825], zeta, zeta, zeta]);
  });

  it('names the same street in search suggestions and in the page data for search engines', async () => {
    const list = await request.get('/api/private/projects').query({ q: 'TWIN COURT' });
    expect(list.body.projects.map(p => [p.district, p.street_name])).toEqual([['26', 'ZETA ROAD'], ['17', 'ALPHA LANE']]);
    const seo = await request.get('/api/seo/metadata?route=/private/twin-court');
    expect(seo.body.json_ld).toContain('"streetAddress":"ZETA ROAD"');
    expect(seo.body.description).toContain('District 26');
  });

  it('with property_type, uses the street of those homes', async () => {
    const { body } = await request.get('/api/private/project-overview').query({ project: 'TWIN COURT', property_type: 'APARTMENT' });
    expect(body.project.street_name).toBe('ALPHA LANE');
    expect(body.coordinates).toEqual({ lat: 1.385, lng: 103.825 });
  });

  it('prefers a named street, and keeps a position saved under another street name', async () => {
    const { body } = await request.get('/api/private/project-overview').query({ project: 'GAP COURT' });
    expect(body.project.street_name).toBe('GAP ROAD');
    expect(body.coordinates).toEqual({ lat: 1.4, lng: 103.8 });
  });

  it('gives a 5-year change only for a project with sales that far back and in the last year', async () => {
    const change = async project => (await request.get('/api/private/project-overview').query({ project })).body.price_trend['5y_change'];
    expect(await change('LONG COURT')).toBe(50);
    expect(await change('SKY HABITAT')).toBe(0); // first sale 2024-06; shown as "--"
    expect(await change('LAPSED COURT')).toBe(0); // no recent sale to compare with
  });

  // Contract: app.js uses coordinates to place the project on the map; missing → no project pin.
  it('returns coordinates for a project that has project_coords', async () => {
    const res = await request.get('/api/private/project-overview?project=SKY+HABITAT');
    expect(res.body).toHaveProperty('coordinates');
    expect(res.body.coordinates).not.toBeNull();
    expect(res.body.coordinates).toHaveProperty('lat');
    expect(res.body.coordinates).toHaveProperty('lng');
  });

  // Contract: $/sqft type cards read prices_by_type[*].avg_psm.
  it('prices_by_type entries have avg_psm field', async () => {
    const res = await request.get('/api/private/project-overview?project=SKY+HABITAT');
    expect(res.body.prices_by_type.length).toBeGreaterThan(0);
    for (const entry of res.body.prices_by_type) {
      expect(entry).toHaveProperty('avg_psm');
    }
  });

  // Cards are per size group (not one per property type); cut-offs match the room buttons: 65 / 85 / 110 sqm.
  it('prices_by_type carries a size_group consistent with the unit area', async () => {
    const res = await request.get('/api/private/project-overview?project=SKY+HABITAT');
    const bandOf = a => (a < 65 ? '2 ROOM' : a < 85 ? '3 ROOM' : a < 110 ? '4 ROOM' : '5 ROOM');
    for (const entry of res.body.prices_by_type) {
      expect(entry.size_group).toBe(bandOf(entry.avg_area));
    }
  });
});

describe('GET /api/private/project-overview?slug=', () => {
  it('resolves the exact project for a slug that fuzzy-matches another', async () => {
    const res = await request.get('/api/private/project-overview?slug=sky');
    expect(res.status).toBe(200);
    expect(res.body.found).toBe(true);
    expect(res.body.project.project).toBe('SKY');
  });

  it('returns found:false for an unknown slug', async () => {
    const res = await request.get('/api/private/project-overview?slug=no-such-project-xyz');
    expect(res.status).toBe(200);
    expect(res.body.found).toBe(false);
  });
});

describe('GET /api/private/property-types', () => {
  it('returns 200 with non-empty property_types array', async () => {
    const res = await request.get('/api/private/property-types');
    expect(res.status).toBe(200);
    expect(res.body.property_types.length).toBeGreaterThan(0);
  });

  it('includes APARTMENT and CONDOMINIUM from fixture data', async () => {
    const res = await request.get('/api/private/property-types');
    const types = res.body.property_types.map(t => t.flat_type);
    expect(types).toContain('APARTMENT');
    expect(types).toContain('CONDOMINIUM');
  });
});

describe('GET /api/private/district-summary', () => {
  it('returns found=false when districts param is missing', async () => {
    const res = await request.get('/api/private/district-summary');
    expect(res.status).toBe(200);
    expect(res.body.found).toBe(false);
  });

  it('returns found=true for district 11 (has fixture data)', async () => {
    const res = await request.get('/api/private/district-summary?districts=11');
    expect(res.status).toBe(200);
    expect(res.body.found).toBe(true);
    expect(res.body).toHaveProperty('top_projects');
    expect(res.body).toHaveProperty('summary');
  });

  it('top_projects includes SKY HABITAT for district 11', async () => {
    const res = await request.get('/api/private/district-summary?districts=11');
    const names = res.body.top_projects.map(p => p.project);
    expect(names).toContain('SKY HABITAT');
  });

  it('returns found=false for district with no data', async () => {
    const res = await request.get('/api/private/district-summary?districts=99');
    expect(res.status).toBe(200);
    expect(res.body.found).toBe(false);
  });

  // Contract: map.js attaches coordinates to private transactions via project_coords.
  it('returns project_coords with latitude and longitude', async () => {
    const res = await request.get('/api/private/district-summary?districts=11');
    expect(res.body).toHaveProperty('project_coords');
    expect(Array.isArray(res.body.project_coords)).toBe(true);
    expect(res.body.project_coords.length).toBeGreaterThan(0);
    const coord = res.body.project_coords[0];
    expect(coord).toHaveProperty('latitude');
    expect(coord).toHaveProperty('longitude');
  });

  // Contract: renderTransactionsTable reads price_per_sqm for deal score coloring.
  it('recent_transactions have price_per_sqm field', async () => {
    const res = await request.get('/api/private/district-summary?districts=11');
    const txs = res.body.recent_transactions || [];
    expect(txs.length).toBeGreaterThan(0);
    for (const tx of txs) {
      expect(tx).toHaveProperty('price_per_sqm');
    }
  });
});

describe('GET /api/private/district-overview', () => {
  it('returns 400 when district param is missing', async () => {
    const res = await request.get('/api/private/district-overview');
    expect(res.status).toBe(400);
  });

  it('returns 200 with correct shape for district 11', async () => {
    const res = await request.get('/api/private/district-overview?district=11');
    expect(res.status).toBe(200);
    expect(res.body.found).toBe(true);
    expect(res.body).toHaveProperty('summary');
    expect(res.body).toHaveProperty('top_projects');
    expect(res.body).toHaveProperty('prices_by_type');
    expect(res.body).toHaveProperty('trend_data');
    expect(res.body).toHaveProperty('recent_transactions');
  });

  it('returns found=false for district with no data', async () => {
    const res = await request.get('/api/private/district-overview?district=99');
    expect(res.status).toBe(200);
    expect(res.body.found).toBe(false);
  });

  // Contract: dual-line chart needs hdb_trend_data. A bug (wrong dataset_source value) caused
  // this to always return an empty array — it had no test, so it shipped undetected.
  it('hdb_trend_data is a non-empty array for a district that has HDB data', async () => {
    // District 11 has TOA PAYOH HDB rows in the fixture
    const res = await request.get('/api/private/district-overview?district=11');
    expect(res.body).toHaveProperty('hdb_trend_data');
    expect(Array.isArray(res.body.hdb_trend_data)).toBe(true);
    expect(res.body.hdb_trend_data.length).toBeGreaterThan(0);
  });

  // Contract: charts.js reads d.avg_psm from trend_data.
  it('trend_data entries have avg_psm field', async () => {
    const res = await request.get('/api/private/district-overview?district=11');
    expect(res.body.trend_data.length).toBeGreaterThan(0);
    for (const entry of res.body.trend_data) {
      expect(entry).toHaveProperty('avg_psm');
    }
  });

  // Contract: map.js uses project_coords to attach lat/lng to private transactions.
  it('returns project_coords with latitude and longitude', async () => {
    const res = await request.get('/api/private/district-overview?district=11');
    expect(res.body).toHaveProperty('project_coords');
    expect(Array.isArray(res.body.project_coords)).toBe(true);
    expect(res.body.project_coords.length).toBeGreaterThan(0);
    const coord = res.body.project_coords[0];
    expect(coord).toHaveProperty('project');
    expect(coord).toHaveProperty('latitude');
    expect(coord).toHaveProperty('longitude');
  });
});

// URA files every landed sale without a named estate under one project name across hundreds of
// streets. Rows, coords and map markers must be per (project, street), or they all collapse
// onto one wrong point.
describe('generic LANDED HOUSING DEVELOPMENT project', () => {
  const LHD = 'LANDED HOUSING DEVELOPMENT';

  it('district-overview returns street_name on recent transactions', async () => {
    const res = await request.get('/api/private/district-overview?district=16');
    const streets = res.body.recent_transactions.filter(t => t.project === LHD).map(t => t.street_name).sort();
    expect(streets).toEqual(['JALAN CHEMPAKA KUNING', 'KEW CRESCENT']);
  });

  it('district-overview returns one coord per street', async () => {
    const res = await request.get('/api/private/district-overview?district=16');
    const coords = res.body.project_coords.filter(c => c.project === LHD);
    expect(coords.map(c => c.street_name).sort()).toEqual(['JALAN CHEMPAKA KUNING', 'KEW CRESCENT']);
    expect(new Set(coords.map(c => c.latitude)).size).toBe(2);
  });

  it('nearby-hdb lists each landed street separately with its own transactions', async () => {
    const res = await request.get('/api/nearby-hdb?lat=1.3300&lng=103.9430');
    const landed = res.body.nearby_projects.filter(p => p.project === LHD);
    expect(landed).toHaveLength(2);
    for (const p of landed) {
      expect(p.tx_count).toBe(1);
      expect(p.recent_transactions).toHaveLength(1);
      expect(p.recent_transactions[0].street_name).toBe(p.street_name);
    }
  });
});

// The generic names cover hundreds of unrelated streets island-wide, so they're not a "project":
// keep them out of project lists, search, slugs and the sitemap — but keep their sales in area stats.
describe('generic project names are not treated as projects', () => {
  const LHD = 'LANDED HOUSING DEVELOPMENT';

  it('district-overview top_projects excludes them, area totals still count them', async () => {
    const res = await request.get('/api/private/district-overview?district=16');
    expect(res.body.top_projects.map(p => p.project)).not.toContain(LHD);
    expect(res.body.recent_transactions.some(t => t.project === LHD)).toBe(true);
  });

  it('district-summary top_projects excludes them', async () => {
    const res = await request.get('/api/private/district-summary?districts=16');
    expect(res.body.top_projects.map(p => p.project)).not.toContain(LHD);
    expect(res.body.summary.total_transactions).toBeGreaterThan(0);
  });

  it('project autocomplete does not offer them', async () => {
    const res = await request.get('/api/private/projects?q=landed');
    expect(res.body.projects).toHaveLength(0);
  });

  it('their slug does not resolve, even via the fuzzy fallback', async () => {
    const exact = await request.get('/api/private/project-overview?slug=landed-housing-development');
    expect(exact.body.found).toBe(false);
    const fuzzy = await request.get('/api/private/project-overview?slug=landed');
    expect(fuzzy.body.found).toBe(false);
  });

  it('their /private/ page is noindex and absent from the sitemap', async () => {
    const meta = await request.get('/api/seo/metadata?route=/private/landed-housing-development');
    expect(meta.body.robots).toBe('noindex, follow');
    const sitemap = await request.get('/api/seo/sitemap');
    const urls = sitemap.body.urls.map(u => u.url);
    expect(urls.some(u => u.endsWith('/private/landed-housing-development'))).toBe(false);
    expect(urls.some(u => u.endsWith('/private/sky-habitat'))).toBe(true);
  });

  it('the bot district page does not link to them', async () => {
    const res = await request.get('/api/seo/metadata?route=/district/16');
    expect(res.body.content_html || '').not.toContain('/private/landed-housing-development');
  });
});

describe('Condo / Apartment price cards', () => {
  it('averages all sales of both labels, splits new from resale, and keeps other types apart', async () => {
    const { body } = await request.get('/api/private/district-overview?district=11');
    const types = body.prices_by_type.map(p => p.property_type);
    expect(types).not.toContain('CONDOMINIUM');
    expect(types).not.toContain('APARTMENT');
    // 2 RM: six SKY HABITAT apartments, the first two sold new
    const small = body.prices_by_type.find(p => p.size_group === '2 ROOM');
    expect(small).toMatchObject({ property_type: 'CONDO / APARTMENT', count: 6, avg_price: 925000, new_avg_psm: 15083, resale_avg_psm: 15583 });
    // D25: 1 new apartment at 20,000 and 2 resale condos at 10,000 and 11,000 — averaging the two averages would give 15,250
    const mixed = (await request.get('/api/private/district-overview?district=25')).body.prices_by_type;
    expect(mixed).toHaveLength(1);
    expect(mixed[0]).toMatchObject({ count: 3, avg_psm: 13667, new_avg_psm: 20000, resale_avg_psm: 10500 });
    const landed = (await request.get('/api/private/district-overview?district=16')).body.prices_by_type;
    expect(landed.map(p => p.property_type)).toEqual(['TERRACE']);
  });

  it("keeps URA's label on each sale and on project pages", async () => {
    const district = (await request.get('/api/private/district-overview?district=11')).body;
    expect(new Set(district.recent_transactions.filter(t => t.project).map(t => t.property_type))).toEqual(new Set(['APARTMENT', 'CONDOMINIUM']));
    const project = (await request.get('/api/private/project-overview?project=THE CANOPY')).body;
    expect(project.prices_by_type.map(p => p.property_type)).toEqual(['CONDOMINIUM']);
  });
});
