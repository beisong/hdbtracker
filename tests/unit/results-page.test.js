'use strict';
// Behaviour across searches: filters, stat labels, and responses that arrive after the user moved on.
// Unlike frontend.test.js, the fake DOM here remembers what was written to it.
const vm = require('vm');
const fs = require('fs');
const path = require('path');

const APP_SRC = fs.readFileSync(path.join(__dirname, '../../public/js/app.js'), 'utf8');

function fakeElement() {
  const classes = new Set();
  const el = {
    value: '', textContent: '', innerHTML: '', className: '', disabled: false, style: {}, options: [{ value: '' }],
    listeners: {},
    classList: {
      contains: c => classes.has(c),
      add: c => classes.add(c),
      remove: c => classes.delete(c),
      toggle: (c, on = !classes.has(c)) => (on ? classes.add(c) : classes.delete(c), on),
    },
    addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
    fire(type) { (el.listeners[type] || []).forEach(fn => fn({ target: el })); },
    remove(i) { if (i != null) el.options.splice(i, 1); },
    appendChild(child) { if (child?.value) el.options.push(child); },
    setAttribute() {}, scrollIntoView() {}, focus() {},
    querySelector: () => null, querySelectorAll: () => [],
  };
  return el;
}

const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

const TREND = { direction: 'stable', '6m_change': 0, '1y_change': 0, '3y_change': 0, '5y_change': 0 };
const hdbTx = (block, price) => ({ month: '2025-05', flat_type: '4 ROOM', block, street_name: 'BEDOK NORTH ST 1', storey_range: '01 TO 03', resale_price: price, price_per_sqm: 5000, floor_area_sqm: 90, remaining_lease_years: 70 });
const TOWN = {
  town: 'BEDOK', data_as_of: '2025-05', street_filtered: false, street_names: [], price_trend: TREND, price_percentiles: {}, prices_by_type: [],
  town_summary: { total_transactions_12m: 2, median_price: 450000, median_psm: 5000, min_price: 400000, max_price: 500000, most_popular_type: '4 ROOM' },
  recent_transactions: [hdbTx('1', 400000), hdbTx('2', 500000)],
};
const PROJECT = {
  found: true, price_trend: TREND, price_percentiles: {}, prices_by_type: [], coordinates: null,
  project: { project: 'SKY HABITAT', street_name: 'BISHAN ST 21', district: '11', market_segment: 'RCR', total_transactions: 1, avg_price: 900000, avg_psm: 15000, tenure: '99-YR LEASEHOLD', latest: '2025-05' },
  recent_transactions: [{ month: '2025-05', property_type: 'APARTMENT', street_name: 'BISHAN ST 21', resale_price: 900000, price_per_sqm: 15000, floor_area_sqm: 60 }],
};
const DISTRICT = {
  found: true, district: '11', district_label: 'D11', price_trend: TREND, price_percentiles: {}, prices_by_type: [], related_hdb_towns: ['BISHAN'],
  summary: { total_transactions: 1, avg_price: 900000, avg_psm: 15000, min_price: 900000, max_price: 900000 },
  recent_transactions: [{ month: '2025-05', property_type: 'APARTMENT', project: 'SKY HABITAT', street_name: 'BISHAN ST 21', resale_price: 900000, price_per_sqm: 15000, floor_area_sqm: 60 }],
};
const VALUATION = {
  found: true, subject: { block: '1', street_name: 'BEDOK NORTH ST 1', flat_type: '4 ROOM', floor_area_sqm: 90 },
  block_facts: { remaining_lease_years: 70, flat_types: [{ flat_type: '4 ROOM', areas: [90], storey_ranges: [] }] },
};

let App, API, els, rows, mapCalls, alerts;
const el = id => (els[id] ||= fakeElement());
const search = (text, opts) => { el('search-input').value = text; return App.search(opts); };

beforeEach(() => {
  els = {};
  mapCalls = [];
  API = {
    resolve: async q => (q === 'BROKEN' ? Promise.reject(new Error('offline'))
      : q === '467360' ? { resolved: true, type: 'address', input: q, address: '311 NEW UPPER CHANGI ROAD', lat: 1.32, lng: 103.93 }
      : /^\d{6}$/.test(q) ? { resolved: true, type: 'hdb', town: 'BEDOK', lat: 1.3, lng: 103.9, address: '1 BEDOK NORTH ST 1' }
        : q.toUpperCase() === 'BEDOK' ? { resolved: true, type: 'hdb', town: 'BEDOK' } : { resolved: false }),
    getAreaOverview: async () => TOWN,
    getDistrictOverview: async () => DISTRICT,
    getDistrictSummary: async () => ({ found: false }),
    searchPrivateProjects: async () => ({ projects: [{ project: 'SKY HABITAT' }] }),
    getPrivateProjectOverview: async () => PROJECT,
    getNearbyHDB: async () => ({}),
    getValuation: async () => VALUATION,
    getSeoMetadata: async () => ({}),
    getStationOverview: async () => ({ hdb: TOWN, priv: { found: false } }),
    getBtoLaunches: async () => ({ launches: [] }),
  };
  const location = { href: 'http://localhost/', pathname: '/', search: '' };
  const ctx = vm.createContext({
    API, console, setTimeout: () => 0, clearTimeout() {}, URLSearchParams, location, navigator: {},
    document: {
      documentElement: fakeElement(), addEventListener() {}, title: '',
      getElementById: el, createElement: fakeElement, querySelector: () => null, querySelectorAll: () => [],
    },
    localStorage: { getItem: () => null, setItem() {} },
    history: { pushState() {}, replaceState() {} },
    Charts: { renderTrendChart() {}, renderDistributionChart() {} },
    TransactionMap: { load: async () => {}, loadPreGeocoded() {}, addNearbyHDB() {}, addNearbyProjects: list => mapCalls.push(list) },
    MrtNearest: { load: async () => null, mrtStations: () => [{ name: 'Bedok', lat: 1.32, lng: 103.93 }], label: () => '' },
  });
  ctx.window = ctx;
  vm.runInContext(APP_SRC + '\nglobalThis.App = App;', ctx);
  App = ctx.App;
  rows = null;
  App.renderTransactionsTable = list => { rows = list; };
  App._showCompareButton = () => {};
  alerts = [];
  App.showAlert = msg => alerts.push(msg);
  App.setupTransactionFilters();
});

describe('transaction filters', () => {
  it.each([['a town', 'Bedok', 2], ['a district', 'D11', 1], ['a private project', 'Sky Habitat', 1]])(
    'a new search for %s is not filtered by the previous search', async (_, query, count) => {
      await search('Bedok');
      el('tx-search').value = 'NOTHING MATCHES THIS';
      await search(query);
      expect(rows).toHaveLength(count);
      expect(el('tx-count').textContent).toBe(`(${count} of ${count})`);
      expect(el('tx-search').value).toBe('');
    });

  it('"Clear filters" sorts, updates the count and adds no listeners', async () => {
    await search('Bedok');
    el('tx-sort').value = 'price-asc';
    el('tx-search').value = 'NOTHING MATCHES THIS';
    el('tx-search').fire('input');
    expect(rows).toHaveLength(0);
    App.clearTransactionFilters();
    App.clearTransactionFilters();
    expect(rows.map(tx => tx.resale_price)).toEqual([500000, 400000]);
    expect(el('tx-count').textContent).toBe('(2 of 2)');
    expect(el('tx-search').listeners.input).toHaveLength(1);
  });
});

describe('an empty list', () => {
  const press = room => { App.selectedFlatTypes.clear(); App.selectedFlatTypes.add(room); App.applyTransactionFilters(); };

  it('names the room type when that is what emptied it, and offers no "Clear filters"', async () => {
    await search('Sky Habitat'); // its one flat counts as 2 RM
    press('5 ROOM');
    expect(rows).toHaveLength(0);
    expect(App._emptyListHtml()).toContain('No 5 Room+ sales in this list');
    expect(App._emptyListHtml()).not.toContain('Clear filters');
  });

  it('offers "Clear filters" while a table filter is set, which keeps the room type', async () => {
    await search('Sky Habitat');
    press('2 ROOM');
    el('tx-search').value = 'NOTHING MATCHES THIS';
    App.applyTransactionFilters();
    expect(App._emptyListHtml()).toContain('Clear filters');
    App.clearTransactionFilters();
    expect(rows).toHaveLength(1);
    expect([...App.selectedFlatTypes]).toEqual(['2 ROOM']);
  });
});

describe('private pages', () => {
  it('marks project rows as private, so they get no HDB price check', async () => {
    await search('Sky Habitat');
    expect(rows.every(tx => tx.is_private)).toBe(true);
  });

  const labels = () => ['median', 'psf', 'range', 'popular'].map(k => el(`stat-${k}-label`).textContent);

  it('labels averages as averages, and restores the HDB labels afterwards', async () => {
    await search('Sky Habitat');
    expect(labels()).toEqual(['Average Price', 'Average $/sqft', 'Tenure', 'District']);
    await search('D11');
    expect(labels()).toEqual(['Average Price', 'Average $/sqft', 'Price Range', 'HDB Town']);
    await search('Bedok');
    expect(labels()).toEqual(['Median Price', 'Median $/sqft', 'Price Range', 'Most Popular']);
  });
});

describe('responses that arrive after the user moved on', () => {
  it('a late valuation card does not open on the next page', async () => {
    const late = deferred();
    API.getValuation = () => late.promise;
    await search('460001');
    await search('D11');
    late.resolve(VALUATION);
    await flush();
    expect(el('valuation-section').classList.contains('hidden')).toBe(true);
    expect(App._val).toBeNull();
  });

  it('late nearby projects are not added to the next page\'s map', async () => {
    const late = deferred();
    API.getNearbyHDB = () => late.promise;
    await search('460001');
    await flush();
    await search('D11');
    late.resolve({ nearby_projects: [{ project: 'SKY HABITAT' }] });
    await flush();
    expect(mapCalls).toEqual([]);
  });

  it.each([
    ['the BTO list', () => App.renderBtoIndex()],
    ['a town comparison', () => App.renderCompareResults([TOWN, { ...TOWN, town: 'BISHAN' }])],
  ])('a late price check does not change the address of %s', async (_, open) => {
    await search('460001');
    await flush();
    const late = deferred();
    API.getValuation = () => late.promise;
    const urls = [];
    App._pushCheckUrl = price => urls.push(price);
    App.renderValuationResult = () => {};
    el('val-price-input').value = '310000';
    const check = App.submitValuation();
    await open();
    late.resolve({ found: true, valuation: { deal_score: 50 } });
    await check;
    expect(urls).toEqual([]);
  });

  it('private sales are listed once when the same town is searched twice', async () => {
    const answers = [deferred(), deferred()];
    let n = 0;
    API.getDistrictSummary = () => answers[n++].promise;
    await search('Bedok');
    await search('Bedok');
    const summary = { found: true, summary: DISTRICT.summary, top_projects: [], recent_transactions: DISTRICT.recent_transactions };
    answers.forEach(a => a.resolve(summary));
    await flush();
    expect(rows).toHaveLength(3); // 2 HDB + 1 private
  });

  it('nearby projects are added when the user stays on the page', async () => {
    API.getNearbyHDB = async () => ({ nearby_projects: [{ project: 'SKY HABITAT' }] });
    await search('460001');
    await flush();
    expect(mapCalls).toHaveLength(1);
  });
});

describe('/check/<postal>?price= links', () => {
  let submitted;
  beforeEach(() => { submitted = []; App.submitValuation = () => submitted.push(el('val-price-input').value); });

  it('runs the price check once the block has loaded', async () => {
    await search('460001', { checkPrice: 685000 });
    await flush();
    expect(submitted).toEqual(['685000']);
  });

  it('a price from a failed link is not submitted for the next block', async () => {
    await search('BROKEN', { checkPrice: 685000 });
    await search('460001');
    await flush();
    expect(submitted).toEqual([]);
  });

  it('a price from a failed link is not submitted for a row clicked on the page still showing', async () => {
    await search('Bedok');
    await search('BROKEN', { checkPrice: 685000 });
    await App.checkLikeThis(hdbTx('2', 500000));
    expect(submitted).toEqual([]);
  });

  it('a price for an address that is not an HDB block is not submitted for a row clicked there', async () => {
    await search('467360', { checkPrice: 600000 });
    await App.checkLikeThis(hdbTx('2', 500000));
    expect(submitted).toEqual([]);
  });

  it('a price is not submitted for a postal page that arrives after its own', async () => {
    const slow = deferred();
    let calls = 0;
    API.getAreaOverview = () => (calls++ === 0 ? slow.promise : Promise.resolve(TOWN)); // 460002 asks first
    const other = search('460002');
    await search('460001', { checkPrice: 250000 });
    await flush();
    expect(submitted).toEqual(['250000']);
    slow.resolve(TOWN);
    await other;
    await flush();
    expect(submitted).toEqual(['250000']);
  });

  it('a price is dropped when its block has no price-check data', async () => {
    API.getValuation = async () => ({ found: false });
    await search('460001', { checkPrice: 685000 });
    await flush();
    API.getValuation = async () => VALUATION;
    await App.checkLikeThis(hdbTx('2', 500000));
    expect(submitted).toEqual([]);
  });
});

describe('BTO launch list', () => {
  it('is hidden once a search shows results', async () => {
    el('bto-index-section').classList.remove('hidden');
    await search('Bedok');
    expect(el('bto-index-section').classList.contains('hidden')).toBe(true);
  });
});

describe('private pages: 5-year change and top projects', () => {
  it('a condo page shows its 5-year change', async () => {
    API.getPrivateProjectOverview = async () => ({ ...PROJECT, price_trend: { ...TREND, '5y_change': 12.5 } });
    await search('Sky Habitat');
    expect(el('trend-5y').innerHTML).toContain('+12.5%');
  });

  it('a district page lists its top projects, and the next page does not', async () => {
    API.getDistrictOverview = async () => ({ ...DISTRICT, top_projects: [{ project: 'SKY HABITAT', tx_count: 8 }, { project: "D'LEEDON", tx_count: 5 }] });
    await search('D11');
    const html = el('top-projects').innerHTML;
    expect(html).toContain('SKY HABITAT');
    expect(html).toContain("value='D\\'LEEDON'");
    await search('Bedok');
    expect(el('top-projects').innerHTML).toBe('');
  });
});

describe('BTO flats and the room buttons', () => {
  it.each([
    ['3-Room / 4-Room (split unrecoverable)', null, ['3 ROOM', '4 ROOM']],
    ['4-Room / 5-Room (split unrecoverable)', null, ['4 ROOM', '5 ROOM']],
    ['5-Room Loft', null, ['5 ROOM']],
    ['3Gen', null, ['5 ROOM']],
    ['Studio Apartment (Type 1)', null, ['2 ROOM']],
    ['Unit type unrecoverable', null, ['2 ROOM', '3 ROOM', '4 ROOM', '5 ROOM']],
    ['2-Room Flexi (Type 1)', '2 ROOM', ['2 ROOM']],
  ])('%s shows under the right buttons', (bto_label, resale_flat_type, groups) => {
    expect([...App.roomGroupsOfBto({ bto_label, resale_flat_type })]).toEqual(groups);
  });

  it('every flat in the records shows under at least one button', () => {
    const { launches } = require('../../scripts/bto_launches.json');
    const flats = launches.flatMap(l => l.projects.flatMap(p => p.flats));
    expect(flats.filter(f => !App.roomGroupsOfBto(f).length)).toEqual([]);
  });

  it('a comparison with another town says so', () => {
    const c = { resale_flat_type: '4 ROOM', comps_count: 12, comps_basis: '3000m', comps_towns: ['JURONG WEST', 'BUKIT BATOK'], median_remaining_lease: 65 };
    expect(App.btoBasisNote(c, 'Tengah')).toBe('Few or no recent 4 room sales in Tengah, so: 12 sales within 3km in Jurong West and Bukit Batok in last 12mo, ~65y lease left');
    expect(App.btoBasisNote({ comps_count: 9, comps_basis: '1000m', median_remaining_lease: null }, 'Bedok')).toBe('9 sales within 1000m in last 12mo');
    const near = { comps_count: 7, comps_basis: '2000m', comps_towns: ['BUKIT BATOK'], median_remaining_lease: 60 };
    expect(App.btoBasisNote(near, 'Tengah')).toBe('7 sales within 2000m in Bukit Batok in last 12mo, ~60y lease left');
    expect(App.btoBasisNote({ ...near, comps_towns: ['BUKIT BATOK', 'TENGAH'] }, 'Tengah')).toBe('7 sales within 2000m in last 12mo, ~60y lease left');
  });
});
