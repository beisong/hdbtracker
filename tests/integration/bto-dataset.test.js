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
