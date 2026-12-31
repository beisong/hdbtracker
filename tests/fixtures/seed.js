'use strict';
const Database = require('better-sqlite3');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Cross-platform temp path (Windows has no /tmp). vitest.config.js imports this
// so the fixture DB and the server's DB_PATH always agree.
const FIXTURE_DB_PATH = path.join(os.tmpdir(), 'worthornot-test.db');
// Separate feedback store so feedback tests never touch a real feedback.db; wiped before and
// after each run so the global daily cap starts from zero.
const FEEDBACK_TEST_DB_PATH = path.join(os.tmpdir(), 'worthornot-feedback-test.db');

function removeFeedbackTestDb() {
  for (const suffix of ['', '-wal', '-shm']) {
    const p = FEEDBACK_TEST_DB_PATH + suffix;
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
}

function createFixtureDb(dbPath = FIXTURE_DB_PATH) {
  // Remove existing file so we get a clean slate each test run
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  if (fs.existsSync(dbPath + '-wal')) fs.unlinkSync(dbPath + '-wal');
  if (fs.existsSync(dbPath + '-shm')) fs.unlinkSync(dbPath + '-shm');

  const db = new Database(dbPath);

  db.exec(`
    CREATE TABLE transactions (
      town TEXT,
      flat_type TEXT,
      block TEXT,
      street_name TEXT,
      storey_range TEXT,
      floor_area_sqm REAL,
      flat_model TEXT,
      remaining_lease_years INTEGER,
      resale_price INTEGER,
      price_per_sqm REAL,
      month TEXT,
      dataset_source TEXT,
      project TEXT,
      district TEXT,
      market_segment TEXT,
      type_of_sale TEXT,
      type_of_area TEXT
    );
    CREATE TABLE project_coords (
      project TEXT NOT NULL,
      district TEXT,
      latitude REAL,
      longitude REAL,
      street_name TEXT NOT NULL DEFAULT '',
      market_segment TEXT,
      PRIMARY KEY (project, street_name)
    );
    CREATE TABLE hdb_block_coords (
      block       TEXT NOT NULL,
      street_name TEXT NOT NULL,
      lat         REAL NOT NULL,
      lng         REAL NOT NULL,
      postal      TEXT,
      PRIMARY KEY (block, street_name)
    );
    CREATE INDEX idx_hdb_coords_latln ON hdb_block_coords(lat, lng);
    CREATE TABLE bto_projects (
      launch_id         TEXT NOT NULL,
      launch_label      TEXT,
      application_start TEXT,
      application_end   TEXT,
      project           TEXT NOT NULL,
      display_name      TEXT,
      town              TEXT NOT NULL,
      classification    TEXT,
      location_desc     TEXT,
      lat               REAL,
      lng               REAL,
      waiting_months    INTEGER,
      bto_label         TEXT,
      resale_flat_type  TEXT,
      floor_area_sqm    REAL,
      units             INTEGER,
      price_min         INTEGER,
      price_max         INTEGER
    );
    CREATE INDEX idx_bto_project ON bto_projects(project);
  `);

  const insertTx = db.prepare(`
    INSERT INTO transactions
      (town, flat_type, block, street_name, storey_range, floor_area_sqm, flat_model,
       remaining_lease_years, resale_price, price_per_sqm, month, dataset_source,
       project, district, market_segment, type_of_sale, type_of_area)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);

  // HDB BEDOK — 10 rows (5 × 3 ROOM, 5 × 4 ROOM)
  const bedokHdb = [
    ['BEDOK','3 ROOM','100','BEDOK NORTH ST 1','01 TO 03',65,'MODEL A',67,280000,4307,'2024-06','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','200','BEDOK NORTH ST 1','04 TO 06',65,'MODEL A',68,285000,4384,'2024-09','HDB',null,null,null,'Resale',null],
    ['BEDOK','4 ROOM','300','BEDOK SOUTH AVE 1','01 TO 03',90,'MODEL A',72,420000,4666,'2024-09','HDB',null,null,null,'Resale',null],
    ['BEDOK','4 ROOM','400','BEDOK SOUTH AVE 1','04 TO 06',90,'MODEL A',73,430000,4777,'2024-11','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','500','BEDOK NORTH ST 1','07 TO 09',65,'MODEL A',69,290000,4461,'2025-01','HDB',null,null,null,'Resale',null],
    ['BEDOK','4 ROOM','600','BEDOK SOUTH AVE 1','07 TO 09',90,'MODEL A',74,440000,4888,'2025-01','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','700','BEDOK NORTH ST 1','10 TO 12',65,'MODEL A',70,295000,4538,'2025-03','HDB',null,null,null,'Resale',null],
    ['BEDOK','4 ROOM','800','BEDOK SOUTH AVE 1','10 TO 12',90,'MODEL A',75,450000,5000,'2025-03','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','900','BEDOK NORTH ST 1','13 TO 15',65,'MODEL A',71,298000,4584,'2025-05','HDB',null,null,null,'Resale',null],
    ['BEDOK','4 ROOM','1000','BEDOK SOUTH AVE 1','13 TO 15',90,'MODEL A',76,455000,5055,'2025-05','HDB',null,null,null,'Resale',null],
  ];

  // HDB BEDOK NORTH — 12 extra 3 ROOM rows so /api/valuation has a high-confidence
  // comp pool (≥15 comps within 500m, similar lease) for postal 460100
  const bedokNorthExtra = [
    ['BEDOK','3 ROOM','100','BEDOK NORTH ST 1','01 TO 03',65,'MODEL A',67,282000,4338,'2024-08','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','100','BEDOK NORTH ST 1','04 TO 06',65,'MODEL A',67,286000,4400,'2024-11','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','100','BEDOK NORTH ST 1','07 TO 09',65,'MODEL A',67,291000,4477,'2025-02','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','100','BEDOK NORTH ST 1','10 TO 12',65,'MODEL A',67,296000,4553,'2025-04','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','200','BEDOK NORTH ST 1','01 TO 03',65,'MODEL A',68,279000,4292,'2024-07','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','200','BEDOK NORTH ST 1','04 TO 06',65,'MODEL A',68,287000,4415,'2024-12','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','200','BEDOK NORTH ST 1','07 TO 09',65,'MODEL A',68,292000,4492,'2025-02','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','200','BEDOK NORTH ST 1','13 TO 15',65,'MODEL A',68,299000,4600,'2025-04','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','500','BEDOK NORTH ST 1','01 TO 03',65,'MODEL A',69,281000,4323,'2024-09','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','500','BEDOK NORTH ST 1','04 TO 06',65,'MODEL A',69,285000,4384,'2024-12','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','500','BEDOK NORTH ST 1','10 TO 12',65,'MODEL A',69,294000,4523,'2025-03','HDB',null,null,null,'Resale',null],
    ['BEDOK','3 ROOM','500','BEDOK NORTH ST 1','13 TO 15',65,'MODEL A',69,300000,4615,'2025-05','HDB',null,null,null,'Resale',null],
  ];

  // HDB TOA PAYOH — 8 rows (4 × 3 ROOM, 4 × 4 ROOM), district 11/12
  const toaPayohHdb = [
    ['TOA PAYOH','3 ROOM','10','TOA PAYOH RISE','01 TO 03',65,'MODEL A',55,270000,4153,'2024-06','HDB',null,'11',null,'Resale',null],
    ['TOA PAYOH','3 ROOM','20','TOA PAYOH RISE','04 TO 06',65,'MODEL A',56,275000,4230,'2024-09','HDB',null,'11',null,'Resale',null],
    ['TOA PAYOH','4 ROOM','30','TOA PAYOH CTRL 1','01 TO 03',90,'MODEL A',58,400000,4444,'2024-11','HDB',null,'11',null,'Resale',null],
    ['TOA PAYOH','4 ROOM','40','TOA PAYOH CTRL 1','04 TO 06',90,'MODEL A',59,410000,4555,'2025-01','HDB',null,'11',null,'Resale',null],
    ['TOA PAYOH','3 ROOM','50','TOA PAYOH RISE','07 TO 09',65,'MODEL A',57,280000,4307,'2025-03','HDB',null,'11',null,'Resale',null],
    ['TOA PAYOH','4 ROOM','60','TOA PAYOH CTRL 1','07 TO 09',90,'MODEL A',60,420000,4666,'2025-03','HDB',null,'11',null,'Resale',null],
    ['TOA PAYOH','3 ROOM','70','TOA PAYOH RISE','10 TO 12',65,'MODEL A',58,282000,4338,'2025-05','HDB',null,'11',null,'Resale',null],
    ['TOA PAYOH','4 ROOM','80','TOA PAYOH CTRL 1','10 TO 12',90,'MODEL A',61,425000,4722,'2025-05','HDB',null,'11',null,'Resale',null],
  ];

  // Private SKY HABITAT — 8 rows, district 11
  const skyHabitat = [
    [null,'APARTMENT',null,'BISHAN ST 21',null,60,null,null,900000,15000,'2024-06','URA_PRIVATE','SKY HABITAT','11','RCR','1','Strata'],
    [null,'APARTMENT',null,'BISHAN ST 21',null,60,null,null,910000,15166,'2024-09','URA_PRIVATE','SKY HABITAT','11','RCR','1','Strata'],
    [null,'APARTMENT',null,'BISHAN ST 21',null,60,null,null,920000,15333,'2024-11','URA_PRIVATE','SKY HABITAT','11','RCR','3','Strata'],
    [null,'APARTMENT',null,'BISHAN ST 21',null,60,null,null,930000,15500,'2025-01','URA_PRIVATE','SKY HABITAT','11','RCR','3','Strata'],
    [null,'CONDOMINIUM',null,'BISHAN ST 21',null,100,null,null,1200000,12000,'2025-01','URA_PRIVATE','SKY HABITAT','11','RCR','3','Strata'],
    [null,'APARTMENT',null,'BISHAN ST 21',null,60,null,null,940000,15666,'2025-03','URA_PRIVATE','SKY HABITAT','11','RCR','3','Strata'],
    [null,'APARTMENT',null,'BISHAN ST 21',null,60,null,null,950000,15833,'2025-05','URA_PRIVATE','SKY HABITAT','11','RCR','3','Strata'],
    [null,'CONDOMINIUM',null,'BISHAN ST 21',null,100,null,null,1220000,12200,'2025-05','URA_PRIVATE','SKY HABITAT','11','RCR','3','Strata'],
  ];

  // Private THE CANOPY — 4 rows, district 11
  const theCanopy = [
    [null,'CONDOMINIUM',null,'TOA PAYOH RISE',null,100,null,null,1100000,11000,'2024-09','URA_PRIVATE','THE CANOPY','11','RCR','1','Strata'],
    [null,'CONDOMINIUM',null,'TOA PAYOH RISE',null,100,null,null,1120000,11200,'2025-01','URA_PRIVATE','THE CANOPY','11','RCR','3','Strata'],
    [null,'CONDOMINIUM',null,'TOA PAYOH RISE',null,100,null,null,1130000,11300,'2025-03','URA_PRIVATE','THE CANOPY','11','RCR','3','Strata'],
    [null,'CONDOMINIUM',null,'TOA PAYOH RISE',null,100,null,null,1150000,11500,'2025-05','URA_PRIVATE','THE CANOPY','11','RCR','3','Strata'],
  ];

  // Private SKY — 1 row. Its slug "sky" fuzzy-matches SKY HABITAT (more transactions), so
  // /private/sky only resolves correctly via the exact slug lookup.
  const sky = [
    [null,'CONDOMINIUM',null,'SKY ROAD',null,80,null,null,800000,10000,'2025-02','URA_PRIVATE','SKY','11','RCR','3','Strata'],
  ];

  // URA's generic LANDED HOUSING DEVELOPMENT name — 2 rows on 2 different streets, district 16.
  // Coords must be per (project, street), not per project.
  const landed = [
    [null,'TERRACE',null,'KEW CRESCENT',null,160,'FREEHOLD',null,4500000,28125,'2025-04','URA_PRIVATE','LANDED HOUSING DEVELOPMENT','16','OCR','3','Land'],
    [null,'TERRACE',null,'JALAN CHEMPAKA KUNING',null,170,'FREEHOLD',null,4800000,28235,'2025-05','URA_PRIVATE','LANDED HOUSING DEVELOPMENT','16','OCR','3','Land'],
  ];

  // District 25: both labels in one size group (100 sqm), the apartment sold new
  const mixedLabels = [
    [null,'APARTMENT',null,'GROVE LANE',null,100,null,null,2000000,20000,'2025-03','URA_PRIVATE','NEW GROVE','25','OCR','1','Strata'],
    [null,'CONDOMINIUM',null,'GROVE LANE',null,100,null,null,1000000,10000,'2025-03','URA_PRIVATE','HILL GROVE','25','OCR','3','Strata'],
    [null,'CONDOMINIUM',null,'GROVE LANE',null,100,null,null,1100000,11000,'2025-04','URA_PRIVATE','HILL GROVE','25','OCR','3','Strata'],
  ];
  // Last sold more than 12 months before the newest fixture sale (2025-05)
  const oldGrove = [
    [null,'CONDOMINIUM',null,'OLD GROVE ROAD',null,100,'FREEHOLD',null,1000000,10000,'2022-01','URA_PRIVATE','OLD GROVE','25','OCR','3','Strata'],
  ];

  // Executive condominiums, district 27 (99-year lease, so lease start = sale year - (99 - remaining)):
  // a 1990s EC, one that reached MOP inside the data window, one still selling new units, one sold
  // out but too young for MOP, and one with a "resale" far too early in its lease to be real
  const ecs = [
    [null,'EXECUTIVE CONDOMINIUM',null,'OLD EC ROAD',null,110,'99-YR LEASEHOLD',74,1000000,9090,'2023-06','URA_PRIVATE','NINETIES EC','27','OCR','3','Strata'],
    [null,'EXECUTIVE CONDOMINIUM',null,'OLD EC ROAD',null,110,'99-YR LEASEHOLD',73,1100000,10000,'2024-08','URA_PRIVATE','NINETIES EC','27','OCR','3','Strata'],
    [null,'EXECUTIVE CONDOMINIUM',null,'MID EC ROAD',null,100,'99-YR LEASEHOLD',90,1300000,13000,'2024-03','URA_PRIVATE','MIDLIFE EC','27','OCR','3','Strata'],
    [null,'EXECUTIVE CONDOMINIUM',null,'MID EC ROAD',null,100,'99-YR LEASEHOLD',89,1350000,13500,'2025-02','URA_PRIVATE','MIDLIFE EC','27','OCR','3','Strata'],
    [null,'EXECUTIVE CONDOMINIUM',null,'NEW EC ROAD',null,100,'99-YR LEASEHOLD',97,1500000,15000,'2024-07','URA_PRIVATE','NEWBORN EC','27','OCR','1','Strata'],
    [null,'EXECUTIVE CONDOMINIUM',null,'NEW EC ROAD',null,100,'99-YR LEASEHOLD',96,1520000,15200,'2025-01','URA_PRIVATE','NEWBORN EC','27','OCR','1','Strata'],
    [null,'EXECUTIVE CONDOMINIUM',null,'NEW EC ROAD',null,100,'99-YR LEASEHOLD',96,1400000,14000,'2023-01','URA_PRIVATE','SOLDOUT EC','27','OCR','1','Strata'],
    [null,'EXECUTIVE CONDOMINIUM',null,'NEW EC ROAD',null,100,'99-YR LEASEHOLD',96,1400000,14000,'2023-02','URA_PRIVATE','MISCODED EC','27','OCR','1','Strata'],
    [null,'EXECUTIVE CONDOMINIUM',null,'NEW EC ROAD',null,100,'99-YR LEASEHOLD',95,1500000,15000,'2024-06','URA_PRIVATE','MISCODED EC','27','OCR','3','Strata'],
  ];

  // One project on two streets, most sales on the one that comes last in the alphabet
  const twoStreets = [
    [null,'APARTMENT',null,'ALPHA LANE',null,100,null,null,1000000,10000,'2025-05','URA_PRIVATE','TWIN COURT','17','OCR','3','Strata'],
    [null,'CONDOMINIUM',null,'ZETA ROAD',null,100,null,null,1000000,10000,'2025-01','URA_PRIVATE','TWIN COURT','26','OCR','3','Strata'],
    [null,'CONDOMINIUM',null,'ZETA ROAD',null,100,null,null,1000000,10000,'2025-02','URA_PRIVATE','TWIN COURT','26','OCR','3','Strata'],
    [null,'CONDOMINIUM',null,'ZETA ROAD',null,100,null,null,1000000,10000,'2025-03','URA_PRIVATE','TWIN COURT','26','OCR','3','Strata'],
    // Sold over almost five years (the fixture's latest month is 2025-05)
    [null,'CONDOMINIUM',null,'LONG ROAD',null,100,null,null,1000000,10000,'2020-07','URA_PRIVATE','LONG COURT','26','OCR','3','Strata'],
    [null,'CONDOMINIUM',null,'LONG ROAD',null,100,null,null,1500000,15000,'2025-04','URA_PRIVATE','LONG COURT','26','OCR','3','Strata'],
    // Last sold more than a year before the latest month
    [null,'CONDOMINIUM',null,'LONG ROAD',null,100,null,null,1000000,10000,'2020-07','URA_PRIVATE','LAPSED COURT','26','OCR','3','Strata'],
    [null,'CONDOMINIUM',null,'LONG ROAD',null,100,null,null,800000,8000,'2021-05','URA_PRIVATE','LAPSED COURT','26','OCR','3','Strata'],
    // Most sales without a street, and a position saved under a street name no sale uses
    [null,'CONDOMINIUM',null,null,null,100,null,null,1000000,10000,'2025-01','URA_PRIVATE','GAP COURT','26','OCR','3','Strata'],
    [null,'CONDOMINIUM',null,null,null,100,null,null,1000000,10000,'2025-02','URA_PRIVATE','GAP COURT','26','OCR','3','Strata'],
    [null,'CONDOMINIUM',null,'GAP ROAD',null,100,null,null,1000000,10000,'2025-03','URA_PRIVATE','GAP COURT','26','OCR','3','Strata'],
  ];

  const insertAll = db.transaction((rows) => {
    for (const row of rows) insertTx.run(...row);
  });
  // PUNGGOL FRESHVIEW's only block — resold at 97y remaining lease, so below the BTO MOP gate
  const punggolFreshview = [
    ['PUNGGOL','4 ROOM','601A','PUNGGOL FIELD','07 TO 09',93,'MODEL A',97,610000,6559,'2025-05','HDB',null,null,null,'Resale',null],
  ];
  // HDB CENTRAL AREA — 5 skewed rows (one outlier) so mean ≠ median in /api/area-overview.
  // 3 ROOM prices 300k/310k/320k/900k → median 315k (mean 457.5k); town median 320k (mean 466k).
  const centralAreaSkewed = [
    ['CENTRAL AREA','3 ROOM','1','SELEGIE RD','01 TO 03',65,'MODEL A',60,300000,4615,'2025-01','HDB',null,null,null,'Resale',null],
    ['CENTRAL AREA','3 ROOM','2','SELEGIE RD','04 TO 06',65,'MODEL A',60,310000,4769,'2025-02','HDB',null,null,null,'Resale',null],
    ['CENTRAL AREA','3 ROOM','3','SELEGIE RD','07 TO 09',65,'MODEL A',60,320000,4923,'2025-03','HDB',null,null,null,'Resale',null],
    ['CENTRAL AREA','3 ROOM','4','SELEGIE RD','40 TO 42',65,'MODEL A',90,900000,13846,'2025-04','HDB',null,null,null,'Resale',null],
    ['CENTRAL AREA','4 ROOM','5','SELEGIE RD','10 TO 12',90,'MODEL A',60,500000,5555,'2025-05','HDB',null,null,null,'Resale',null],
  ];
  insertAll([...bedokHdb, ...bedokNorthExtra, ...toaPayohHdb, ...skyHabitat, ...theCanopy, ...sky, ...punggolFreshview, ...centralAreaSkewed, ...landed, ...oldGrove, ...mixedLabels, ...ecs, ...twoStreets]);

  // Project coords
  const insertCoord = db.prepare(`
    INSERT INTO project_coords (project, district, latitude, longitude, street_name, market_segment)
    VALUES (?,?,?,?,?,?)
  `);
  insertCoord.run('SKY HABITAT', '11', 1.3521, 103.8198, 'BISHAN ST 21', 'RCR');
  insertCoord.run('THE CANOPY', '11', 1.3400, 103.8450, 'TOA PAYOH RISE', 'RCR');
  insertCoord.run('LANDED HOUSING DEVELOPMENT', '16', 1.3290, 103.9420, 'KEW CRESCENT', 'OCR');
  insertCoord.run('LANDED HOUSING DEVELOPMENT', '16', 1.3310, 103.9440, 'JALAN CHEMPAKA KUNING', 'OCR');

  insertCoord.run('TWIN COURT', '26', 1.3850, 103.8250, 'ALPHA LANE', 'OCR');
  insertCoord.run('TWIN COURT', '26', 1.3900, 103.8300, 'ZETA ROAD', 'OCR');
  insertCoord.run('GAP COURT', '26', 1.4000, 103.8000, 'FORMER ROAD', 'OCR');
  insertCoord.run('OLD GROVE', '25', 1.4400, 103.7800, 'OLD GROVE ROAD', 'OCR');

  // HDB block coords — covers BEDOK fixture addresses
  const insertBlock = db.prepare(`
    INSERT INTO hdb_block_coords (block, street_name, lat, lng, postal) VALUES (?,?,?,?,?)
  `);
  insertBlock.run('100', 'BEDOK NORTH ST 1', 1.3250, 103.9300, '460100');
  insertBlock.run('200', 'BEDOK NORTH ST 1', 1.3252, 103.9302, '460200');
  insertBlock.run('500', 'BEDOK NORTH ST 1', 1.3254, 103.9304, '460500');
  insertBlock.run('700', 'BEDOK NORTH ST 1', 1.3256, 103.9306, '460700');
  insertBlock.run('900', 'BEDOK NORTH ST 1', 1.3258, 103.9308, '460900');
  // Block with no sales, beside the ones above — its town must come from its neighbours
  insertBlock.run('950', 'BEDOK NORTH ST 1', 1.3259, 103.9309, '460950');
  // BEDOK SOUTH AVE 1 blocks — ~2km away from BEDOK NORTH ST 1
  insertBlock.run('300', 'BEDOK SOUTH AVE 1', 1.3100, 103.9200, '460300');
  insertBlock.run('400', 'BEDOK SOUTH AVE 1', 1.3102, 103.9202, '460400');
  // TOA PAYOH blocks — give the town a centroid for /compare/ sitemap pairs (~9km from Bedok)
  insertBlock.run('10', 'TOA PAYOH RISE', 1.3350, 103.8480, '310010');
  insertBlock.run('30', 'TOA PAYOH CTRL 1', 1.3340, 103.8500, '310030');
  // CENTRAL AREA block beside the Toa Payoh ones, so an 800m station search spans two towns
  insertBlock.run('1', 'SELEGIE RD', 1.3330, 103.8490, '180001');

  // BTO projects — one priced (inside the BEDOK NORTH ST 1 cluster, so the 1000m
  // comps ladder finds the 3-ROOM/4-ROOM resale rows above), one upcoming (no
  // flats/coords yet).
  const insertBto = db.prepare(`
    INSERT INTO bto_projects (launch_id, launch_label, application_start, application_end,
      project, display_name, town, classification, location_desc, lat, lng, waiting_months,
      bto_label, resale_flat_type, floor_area_sqm, units, price_min, price_max)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insertBtoAll = db.transaction((rows) => { for (const r of rows) insertBto.run(...r); });
  insertBtoAll([
    ['2026-06', 'June 2026 BTO', '2026-06-17', '2026-06-24', 'BEDOK VISTA CREST', 'Bedok Vista Crest', 'BEDOK', 'Standard', 'Near Bedok North', 1.3253, 103.9303, 40, '3-Room', '3 ROOM', 65, 200, 250000, 280000],
    ['2026-06', 'June 2026 BTO', '2026-06-17', '2026-06-24', 'BEDOK VISTA CREST', 'Bedok Vista Crest', 'BEDOK', 'Standard', 'Near Bedok North', 1.3253, 103.9303, 40, '4-Room', '4 ROOM', 90, 300, 320000, 360000],
    // Past MOP — its blocks (tests/fixtures/bto_project_blocks.json) are the BEDOK NORTH ST 1
    // resale blocks 100/200 above, all well under 95y remaining lease.
    ['2015-05', 'May 2015 BTO', '2015-05-26', '2015-06-01', 'BEDOK NORTH GROVE', 'Bedok North Grove', 'BEDOK', null, 'Bedok North St 1', 1.3253, 103.9303, null, '3-Room', '3 ROOM', 65, 100, 150000, 170000],
    // Resold only at ≥95y remaining lease — not yet treated as past MOP.
    ['2020-01', 'January 2020 BTO', '2020-01-20', '2020-01-27', 'PUNGGOL FRESHVIEW', 'Punggol Freshview', 'PUNGGOL', null, 'Punggol Field', 1.3950, 103.9000, null, '4-Room', '4 ROOM', 90, 100, 300000, 330000],
    ['2012-03', 'March 2012 BTO', '2012-03-27', '2012-04-02', 'GOLDEN CLOVER', 'Golden Clover', 'TOA PAYOH', null, 'Kim Keat Avenue', 1.3310, 103.8560, null, 'Studio Apartment (Type 1)', null, 35, 50, 90000, 100000],
    // Punctuated keys a de-slugged name can't recover ("@", "(PHASE 1)"): /bto/<slug> deep links
    // must resolve both exactly.
    ['2007-12', 'December 2007 BTO', '2007-12-27', null, 'JADE SPRING @ YISHUN (PHASE 1)', 'Jade Spring @ Yishun (Phase 1)', 'YISHUN', null, 'Yishun Ring Road', 1.4300, 103.8400, null, '4-Room', '4 ROOM', null, 336, 183000, 246000],
    ['2008-03', 'March 2008 BTO', '2008-03-26', null, 'JADE SPRING @ YISHUN (PHASE 2)', 'Jade Spring @ Yishun (Phase 2)', 'YISHUN', null, 'Yishun Ring Road', 1.4300, 103.8400, null, '4-Room', '4 ROOM', null, 192, 190000, 250000],
    ['2026-11', 'November 2026 BTO (upcoming)', null, null, 'TOA PAYOH SUMMIT', 'Toa Payoh Summit', 'TOA PAYOH', 'Plus', 'TBD', null, null, null, '', null, null, null, null, null],
  ]);

  db.close();

  return {
    dbPath,
    cleanup() {
      if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    },
  };
}

module.exports = { createFixtureDb, FIXTURE_DB_PATH, FEEDBACK_TEST_DB_PATH, removeFeedbackTestDb };
