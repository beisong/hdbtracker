'use strict';
// Runs against the real scripts/bto_launches.json and block map, not the fixture's own BTO rows:
// a DB without a bto_projects table makes the server seed one from the JSON at startup.
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createFixtureDb } = require('../fixtures/seed.js');

const dbPath = path.join(os.tmpdir(), `worthornot-bto-dataset-${process.pid}.db`);
createFixtureDb(dbPath);
const setup = new Database(dbPath);
setup.pragma('journal_mode = WAL'); // like production; startup skips seeding on a non-WAL file
setup.exec(`
  DROP TABLE bto_projects;
  INSERT INTO transactions (town, flat_type, block, street_name, storey_range, floor_area_sqm,
    remaining_lease_years, resale_price, price_per_sqm, month, dataset_source)
  VALUES ('QUEENSTOWN', '3 ROOM', '95', 'DAWSON RD', '10 TO 12', 63, 94, 900000, 14286, '2026-04', 'HDB');
`);
// About 2.6 km south of the Tengah projects, in the next town: 4-room sales, and too few 3-room ones
setup.exec("INSERT INTO hdb_block_coords (block, street_name, lat, lng, postal) VALUES ('900', 'JURONG WEST ST 91', 1.335, 103.734, '640900')");
const sale = setup.prepare(`INSERT INTO transactions (town, flat_type, block, street_name, storey_range, floor_area_sqm,
  remaining_lease_years, resale_price, price_per_sqm, month, dataset_source)
  VALUES ('JURONG WEST', ?, '900', 'JURONG WEST ST 91', '01 TO 03', 90, 65, ?, 5000, '2026-03', 'HDB')`);
for (const price of [500000, 510000, 520000, 530000, 540000]) sale.run('4 ROOM', price);
sale.run('3 ROOM', 400000);
setup.close();
process.env.DB_PATH = dbPath;
process.env.BTO_BLOCKS_PATH = path.join(__dirname, '..', '..', 'scripts', 'bto_project_blocks.json');
const request = require('../helpers/createApp.js');

afterAll(() => {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
});

describe('SkyParc @ Dawson (SERS replacement project, not a BTO exercise)', () => {
  it.each(['skyparc', 'SkyParc @ Dawson'])('is suggested in the search bar for "%s"', async (q) => {
    const res = await request.get('/api/bto/projects').query({ q });
    expect(res.body.projects.map(p => p.display_name)).toContain('SkyParc @ Dawson');
  });

  it('opens as a BTO project when the full name is entered', async () => {
    const res = await request.get('/api/resolve').query({ q: 'SkyParc @ Dawson' });
    expect(res.body).toMatchObject({ resolved: true, type: 'bto', project: 'SKYPARC @ DAWSON', town: 'QUEENSTOWN' });
  });

  it('has a page with its 810 flats and the resales of blocks 94 to 96', async () => {
    const res = await request.get('/api/bto/project-overview?slug=skyparc-dawson');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('closed');
    expect(res.body.flats.reduce((n, f) => n + f.units, 0)).toBe(810);
    expect(res.body.project_resale.blocks).toEqual(['95 DAWSON RD']);
  });

  it('is not described as a BTO launch in its page title and description', async () => {
    const res = await request.get('/api/seo/metadata?route=/bto/skyparc-dawson');
    expect(res.body.title).toContain('(June 2014 SERS)');
    expect(res.body.description).toContain('SERS');
    expect(res.body.description).not.toMatch(/Launched as a BTO/);
  });
});

// Unit totals are HDB's own per-block counts (data.gov.sg "HDB Property Information")
describe('names used by two launches', () => {
  it('all carry a suffix, so no key is just the shared name', () => {
    const { launches } = require('../../scripts/bto_launches.json');
    const names = launches.flatMap(l => l.projects.map(p => p.project));
    const shared = new Set(names.filter(n => n.endsWith(')')).map(n => n.replace(/ \([^()]*\)$/, '')));
    expect(names.filter(n => shared.has(n))).toEqual([]);
    const blocks = Object.keys(require('../../scripts/bto_project_blocks.json').projects);
    expect(blocks.filter(n => !names.includes(n))).toEqual([]);
  });

  it('never share a block that has resales, so each page shows only its own', () => {
    const { projects } = require('../../scripts/bto_project_blocks.json');
    const owner = {};
    const shared = [];
    for (const [project, { blocks }] of Object.entries(projects)) {
      for (const b of blocks.filter(b => b.lease_year != null)) { // null: carparks and pavilions, never resold
        const key = `${b.block} ${b.street_name}`;
        if (owner[key]) shared.push(`${key}: ${owner[key]} and ${project}`);
        else owner[key] = project;
      }
    }
    expect(shared).toEqual([]);
  });

  it.each([
    ['Jade Spring @ Yishun', 'JADE SPRING @ YISHUN (PHASE 2)'],
    ['the coris', 'THE CORIS (PHASE 2)'],
    ['The Coris (Phase 1)', 'THE CORIS (PHASE 1)'],
    ['Segar Meadows', 'SEGAR MEADOWS (JUL 2011)'],
    ['Segar Meadows (Nov 2007)', 'SEGAR MEADOWS (NOV 2007)'],
  ])('typing "%s" opens %s', async (q, project) => {
    const { body } = await request.get('/api/resolve').query({ q });
    expect(body).toMatchObject({ resolved: true, type: 'bto', project });
  });
});

describe('other SERS replacement projects', () => {
  it.each([
    ['Dawson Vista', 'dawson-vista', 'June 2014 SERS', 242],
    ['SkyOasis @ Dawson', 'skyoasis-dawson', 'June 2014 SERS', 1192],
    ['SkyResidence @ Dawson', 'skyresidence-dawson', 'June 2014 SERS', 1217],
    ['MacPherson Blossom', 'macpherson-blossom', 'May 2018 SERS', 630],
  ])('%s is searchable and has its page', async (name, slug, label, units) => {
    const found = await request.get('/api/bto/projects').query({ q: name });
    expect(found.body.projects.map(p => p.display_name)).toContain(name);
    const resolved = await request.get('/api/resolve').query({ q: name });
    expect(resolved.body).toMatchObject({ resolved: true, type: 'bto', display_name: name });
    const { body } = await request.get('/api/bto/project-overview').query({ slug });
    expect(body).toMatchObject({ launch_label: label, status: 'closed' });
    expect(body.lat).toBeGreaterThan(1.2);
    expect(body.flats.reduce((n, f) => n + f.units, 0)).toBe(units);
  });

  it('page text for a project with no resales yet is not about a BTO launch or a missing price', async () => {
    const { body } = await request.get('/api/seo/metadata?route=/bto/macpherson-blossom');
    expect(body.title).toBe('MacPherson Blossom — 2 Room/3 Room/4 Room/5 Room+ SERS Flats in Geylang (May 2018) | WorthIt');
    expect(body.description).toContain('MacPherson Blossom SERS in Geylang');
    expect(body.content_html).not.toMatch(/not been released yet|BTO flats priced|>0 sqft/);
  });
});

// Many older launches have no floor area, waiting time or top price in the records
describe('launches with missing values', () => {
  it('leaves unknown values out of the page text instead of printing 0 or N/A', async () => {
    const { body } = await request.get('/api/seo/metadata?route=/bto/yishun-natura');
    expect(body.content_html).toContain('from $164k');
    expect(body.content_html).toContain('flats start from $164k');
    expect(body.content_html).not.toMatch(/>0 sqft|0-year wait|N\/A|null/);
  });
});

describe('BTO projects in a town without resales (Tengah)', () => {
  const comparison = async slug => Object.fromEntries((await request.get('/api/bto/project-overview').query({ slug })).body.comparison.map(c => [c.resale_flat_type, c]));

  it('compares with the nearest flats in other towns, and names the towns', async () => {
    const c = await comparison('plantation-acres');
    expect(c['4 ROOM']).toMatchObject({ comps_count: 5, comps_basis: '3000m', comps_towns: ['JURONG WEST'], resale_median: 520000 });
  });

  it('gives no comparison when too few flats are near enough', async () => {
    const c = await comparison('plantation-acres');
    expect(c['3 ROOM']).toMatchObject({ comps_count: 0, comps_basis: null, resale_median: null });
  });
});
