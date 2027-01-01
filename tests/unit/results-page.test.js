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

let App, API, ctx, els, rows, mapCalls, alerts, pushed;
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
    getStreetOverview: async () => ({ hdb: { ...TOWN, near_street: { name: 'Bedok North St 1', slug: 'bedok-north-street-1', lines: [] } }, priv: { found: false } }),
    getBtoProjectOverviewBySlug: async () => ({ found: false, error: 'none' }),
    getPrivateProjectOverviewBySlug: async () => PROJECT,
    getValuation: async () => VALUATION,
    getSeoMetadata: async () => ({}),
    getStationOverview: async () => ({ hdb: TOWN, priv: { found: false } }),
    getBtoLaunches: async () => ({ launches: [] }),
  };
  const location = { href: 'http://localhost/', pathname: '/', search: '' };
  pushed = [];
  ctx = vm.createContext({
    API, console, setTimeout: () => 0, clearTimeout() {}, URLSearchParams, location, navigator: {},
    document: {
      documentElement: fakeElement(), addEventListener() {}, title: '',
      getElementById: el, createElement: fakeElement, querySelector: () => null, querySelectorAll: () => [],
    },
    localStorage: { getItem: () => null, setItem() {} },
    history: {
      pushState: (...a) => { pushed.push(a[2]); [location.pathname, location.search = ''] = a[2].split(/(?=\?)/); },
      replaceState: (...a) => { [location.pathname, location.search = ''] = a[2].split(/(?=\?)/); },
    },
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
    const resolve = API.resolve;
    API.resolve = q => (q === '460002' ? slow.promise.then(() => resolve(q)) : resolve(q));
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

// Only the newest search or link may change the page; a room button belongs to it
describe('overlapping searches', () => {
  const title = () => el('town-title').textContent + el('town-title').innerHTML;
  const press = room => App._pressRoomButton(room);
  /** Delays the first call of an API method until the returned function is called */
  const hold = method => {
    const gate = deferred(), real = API[method];
    let first = true;
    API[method] = (...args) => { if (!first) return real(...args); first = false; return gate.promise.then(() => real(...args)); };
    return gate.resolve;
  };

  beforeEach(() => {
    App._renderBtoFiltered = () => {}; App._loadBtoMap = () => {};
    App._towns = ['BEDOK', 'BISHAN']; App._townsLoaded = true;
    el('results-section').classList.add('hidden');
  });

  describe.each([
    ['a district', 'getDistrictOverview', () => search('D11')],
    ['a town', 'getAreaOverview', () => search('Bedok')],
    ['a condo', 'getPrivateProjectOverview', () => search('Sky Habitat')],
    ['a station', 'getStationOverview', () => search('Bedok MRT')],
    ['a street', 'getStreetOverview', () => search('x', { street: 'bedok-north-street-1' })],
    ['a condo link', 'getPrivateProjectOverviewBySlug', () => { ctx.location.pathname = '/private/sky-habitat'; return App.handleUrlRoute(); }],
    ['the BTO list', 'getBtoLaunches', () => App.renderBtoIndex()],
    ['a comparison', 'getAreaOverview', () => App.loadCompare(['BEDOK', 'BISHAN'])],
  ])('a slow answer for %s', (_, method, open) => {
    it.each([['works', true], ['fails', false]])('that %s changes nothing after a newer search', async (__, works) => {
      const release = hold(method);
      if (!works) { const held = API[method]; let n = 0; API[method] = (...a) => (n++ ? held(...a) : held(...a).then(() => { throw new Error('offline'); })); }
      const older = open();
      await flush();
      await search('460001');
      const before = title(), town = App.currentTown;
      const url = pushed.length;
      release();
      await older;
      await flush();
      expect(title()).toBe(before);
      expect([App.currentTown, App.currentPostalCode, App.pinnedBlock]).toEqual([town, '460001', '1']);
      expect(el('results-section').classList.contains('hidden')).toBe(false);
      expect(pushed).toHaveLength(url);
      expect(alerts).toEqual([]);
    });
  });

  it('the search button stays busy until the newest search is done', async () => {
    const releaseOld = hold('getDistrictOverview'), releaseNew = hold('getAreaOverview');
    const older = search('D11');
    const newer = search('Bedok');
    releaseOld(); await older;
    expect(el('search-btn').disabled).toBe(true);
    releaseNew(); await newer;
    expect(el('search-btn').disabled).toBe(false);
  });

  it('a room button during a search repeats that search with the new rooms', async () => {
    await search('Bedok');
    const release = hold('getDistrictOverview');
    const older = search('D11');
    await flush();
    await press('3 ROOM');
    release(); await older;
    expect(App.lastResolvedData.isDistrict).toBe(true);
    expect([...App.selectedFlatTypes]).toEqual(['3 ROOM']);
  });

  it('a room button while a link opens leaves the link alone', async () => {
    await search('Bedok');
    const release = hold('getPrivateProjectOverviewBySlug');
    ctx.location.pathname = '/private/sky-habitat';
    const link = App.handleUrlRoute();
    await flush();
    await press('2 ROOM');
    release(); await link;
    expect(App.lastResolvedData.isPrivate).toBe(true);
    expect(rows).toHaveLength(1);
  });

  it('a /check price survives a room button pressed while the block loads', async () => {
    const submitted = [];
    App.submitValuation = () => submitted.push(el('val-price-input').value);
    const release = hold('getAreaOverview');
    const check = search('460001', { checkPrice: 685000 });
    await flush();
    await press('4 ROOM');
    release(); await check; await flush();
    expect(submitted).toEqual(['685000']);
  });

  it('a checked /check price survives a room button pressed once the block shows, for the same flat', async () => {
    const priced = [];
    const facts = { remaining_lease_years: 70, flat_types: [{ flat_type: '4 ROOM', areas: [90, 93], storey_ranges: ['01 TO 03', '10 TO 12'] }, { flat_type: '5 ROOM', areas: [110], storey_ranges: [] }] };
    API.getValuation = async p => {
      if (p.price) priced.push([p.price, p.flat_type, p.area_sqm, p.storey_range]);
      return { ...VALUATION, subject: { ...VALUATION.subject, flat_type: '5 ROOM' }, block_facts: facts, ...(p.price && { valuation: {} }) };
    };
    App.renderValuationResult = () => {};
    await search('460001', { checkPrice: 685000 });
    await flush();
    Object.assign(App._val, { selType: '4 ROOM', selArea: 93, selStorey: '10 TO 12' }); // the user picks another flat in the card
    await App.submitValuation();
    await press('4 ROOM');
    await flush();
    expect(priced.slice(1)).toEqual([[685000, '4 ROOM', 93, '10 TO 12'], [685000, '4 ROOM', 93, '10 TO 12']]);
    expect(el('val-price-input').value).toBe('685000');
    expect(pushed.at(-1)).toBe('/check/460001?price=685000');
  });

  it('a /check price survives a room button pressed while its check is loading', async () => {
    const priced = [];
    const gate = deferred();
    API.getValuation = async p => {
      if (!p.price) return VALUATION;
      priced.push(p.price);
      if (priced.length === 1) await gate.promise;
      return { ...VALUATION, valuation: {} };
    };
    App.renderValuationResult = () => {};
    await search('460001', { checkPrice: 685000 });
    await flush();
    await press('4 ROOM');
    gate.resolve();
    await flush();
    expect(priced).toEqual([685000, 685000]);
    expect(el('val-price-input').value).toBe('685000');
  });

  describe.each([
    ['town', 'Bedok', 'getAreaOverview', 1], ['postal', '460001', 'getAreaOverview', 1],
    ['other postal', '467360', 'getStationOverview', 2], ['MRT', 'Bedok MRT', 'getStationOverview', 2],
    ['street', 'Bedok North St 1', 'getStreetOverview', 1],
  ])('room buttons on a %s page', (kind, query, method, at) => {
    let asked;
    beforeEach(async () => {
      await search(query, kind === 'street' ? { street: 'bedok-north-street-1' } : {});
      asked = [];
      const real = API[method];
      API[method] = (...args) => { asked.push(args[at]); return real(...args); };
    });

    it.each([['empty', ''], ['holding words not searched yet', 'D11']])('reload the page on screen with the search box %s', async (_, box) => {
      const before = title();
      el('search-input').value = box;
      await press('4 ROOM');
      expect(asked).toEqual(['4 ROOM']);
      expect(title()).toBe(before);
      expect(alerts).toEqual([]);
    });

    it('still do after a search that found nothing', async () => {
      API.getDistrictOverview = async () => ({ found: false });
      await search('D99');
      const before = title();
      await press('4 ROOM');
      expect(asked).toEqual(['4 ROOM']);
      expect(title()).toBe(before);
    });

    it('go back to the rooms on screen when the reload fails', async () => {
      const real = API[method];
      API[method] = async () => { throw new Error('offline'); };
      await press('4 ROOM');
      expect([...App.selectedFlatTypes]).toEqual([]);
      API[method] = real;
      await press('4 ROOM');
      expect([...App.selectedFlatTypes]).toEqual(['4 ROOM']);
    });
  });

  describe.each([
    ['finds nothing', () => { API.getDistrictOverview = async () => ({ found: false }); }],
    ['fails', () => { API.getDistrictOverview = async () => { throw new Error('offline'); }; }],
  ])('when the newest search %s, the page that was loading still opens', (_, breakD99) => {
    beforeEach(breakD99);

    it.each([
      ['a search', 'getAreaOverview', () => search('460001'), () => App.currentPostalCode === '460001'],
      ['a link', 'getPrivateProjectOverviewBySlug', () => { ctx.location.pathname = '/private/sky-habitat'; return App.handleUrlRoute(); }, () => App.lastResolvedData.isPrivate],
      ['a town link', 'getAreaOverview', () => { ctx.location.pathname = '/hdb/bedok'; return App.handleUrlRoute(); }, () => App.currentTown === 'BEDOK'],
      ['the BTO list', 'getBtoLaunches', () => App.renderBtoIndex(), () => !el('bto-index-section').classList.contains('hidden')],
      ['a comparison', 'getAreaOverview', () => App.loadCompare(['BEDOK', 'BISHAN']), () => !el('compare-section').classList.contains('hidden')],
    ])('%s', async (__, method, open, opened) => {
      el('bto-index-section').classList.add('hidden');
      el('compare-section').classList.add('hidden');
      const release = hold(method);
      const older = open();
      await flush();
      await search('D99');
      release();
      await older;
      await flush();
      expect(alerts).toHaveLength(1);
      expect(opened()).toBe(true);
      expect(el('search-btn').disabled).toBe(false);
    });
  });

  it('a search that finds nothing by itself tries once, whatever opened it', async () => {
    let tries = 0;
    API.resolve = async () => { tries++; return { resolved: false, message: 'none' }; };
    API.searchPrivateProjects = async () => ({ projects: [] });
    API.searchStreets = async () => ({ streets: [] });
    API.getPrivateProjectOverviewBySlug = async () => ({ found: false });
    for (const path of ['/private/nowhere', '/bto/nowhere', '/postal/999999']) {
      tries = 0;
      ctx.location.pathname = path;
      await App.handleUrlRoute();
      await flush();
      expect(tries, path).toBe(1);
    }
  });

  it.each([
    ['condo', '/private/sky-habitat', 'getPrivateProjectOverviewBySlug', () => App.lastResolvedData?.isPrivate],
    ['BTO', '/bto/some-bto', 'getBtoProjectOverviewBySlug', () => App.lastResolvedData?.isBto],
  ])('a %s link interrupted by a dead link opens at its own address, and the dead link is tried once', async (_, path, method, opened) => {
    API.resolve = async () => ({ resolved: false, message: 'none' });
    API.searchPrivateProjects = async () => ({ projects: [] });
    API.searchStreets = async () => ({ streets: [] });
    const condo = API.getPrivateProjectOverviewBySlug;
    API.getPrivateProjectOverviewBySlug = async slug => (slug === 'nowhere' ? { found: false } : condo());
    API.getBtoProjectOverviewBySlug = async () => ({ project: 'SOME BTO', display_name: 'Some BTO', town: 'BEDOK', status: 'closed', flats: [], launch_label: '' });
    const release = hold(method);
    if (method === 'getPrivateProjectOverviewBySlug') { const held = API[method]; API[method] = slug => (slug === 'nowhere' ? condo().then(() => ({ found: false })) : held(slug)); }
    ctx.location.pathname = path;
    const link = App.handleUrlRoute();
    await flush();
    ctx.location.pathname = '/private/nowhere';
    await App.handleUrlRoute();
    release(); await link; await flush();
    expect(alerts).toHaveLength(1);
    expect(opened()).toBe(true);
    expect(pushed.at(-1)).toMatch(path.split('/')[1]);
  });

  it('repeating a search that finds nothing asks once per press', async () => {
    let asked = 0;
    API.getDistrictOverview = async () => { asked++; return { found: false }; };
    await Promise.all([search('D99'), search('D99'), search('D99')]);
    await flush();
    expect(asked).toBe(3);
  });

  it('going back to the home page cancels what was loading', async () => {
    const release = hold('getAreaOverview');
    const older = search('Bedok');
    await flush();
    ctx.location.pathname = '/';
    await App.handleUrlRoute();
    release(); await older; await flush();
    expect(App.currentTown).toBeFalsy();
  });

  it('a comparison that fails to load gets its text back', async () => {
    await App.loadCompare(['BEDOK', 'BISHAN']);
    const text = el('compare-subtitle').textContent;
    API.getAreaOverview = async () => { throw new Error('offline'); };
    await App.loadCompare(['BEDOK', 'BISHAN', 'YISHUN']);
    expect(alerts).toHaveLength(1);
    expect(text).not.toBe('Loading…');
    expect(el('compare-subtitle').textContent).toBe(text);
  });

  it('a BTO list that fails to load says so', async () => {
    API.getBtoLaunches = async () => { throw new Error('offline'); };
    await App.renderBtoIndex();
    expect(alerts).toHaveLength(1);
  });

  it('a room button on the BTO list opens nothing', async () => {
    await search('Bedok');
    await App.renderBtoIndex();
    let asked = 0;
    API.getAreaOverview = async () => { asked++; return TOWN; };
    await press('4 ROOM');
    expect(asked).toBe(0);
    expect(el('bto-index-section').classList.contains('hidden')).toBe(false);
  });

  it('of two row prices clicked quickly, the last one opens', async () => {
    await search('Bedok');
    const slow = deferred(), of = block => ({ ...VALUATION, subject: { ...VALUATION.subject, block } });
    API.getValuation = ({ block }) => (block === '1' ? slow.promise : Promise.resolve(of('2')));
    const first = App.checkLikeThis(hdbTx('1', 400000));
    await App.checkLikeThis(hdbTx('2', 500000));
    slow.resolve(of('1'));
    await first;
    expect(App._val.subject.block).toBe('2');
    expect(el('val-price-input').value).toBe('500,000');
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

describe('Back and Forward', () => {
  const go = path => { ctx.location.pathname = path; return App._onPopState(); };

  it('a link that fails to load does not leave the old page under its address', async () => {
    await search('Bedok');
    API.getDistrictOverview = async () => { throw new Error('offline'); };
    await go('/district/11');
    await flush();
    expect(el('results-section').classList.contains('hidden')).toBe(true);
    expect(alerts).toHaveLength(1);
  });

  it('a failed link while a search loads hides the old page and does not start that search again', async () => {
    await search('Bedok');
    const slow = deferred();
    let districtCalls = 0;
    API.getDistrictOverview = () => { districtCalls++; return slow.promise.then(() => { throw new Error('offline'); }); };
    API.getPrivateProjectOverviewBySlug = async () => { throw new Error('offline'); };
    API.searchPrivateProjects = async () => { throw new Error('offline'); };
    const loading = search('D11');
    await flush();
    const back = go('/private/sky-habitat');
    slow.resolve();
    await back; await loading; await flush();
    expect(districtCalls).toBe(1);
    expect(el('results-section').classList.contains('hidden')).toBe(true);
  });

  it('a room button pressed while a failing link loads does not leave the old page either', async () => {
    App._towns = ['BEDOK']; App._townsLoaded = true;
    await search('D11');
    const slow = deferred();
    let asked = 0;
    API.getAreaOverview = () => { asked++; return slow.promise.then(() => { throw new Error('offline'); }); };
    const back = go('/hdb/bedok');
    await flush();
    const room = App._pressRoomButton('4 ROOM');
    slow.resolve();
    await back; await room; await flush();
    expect(asked).toBe(2); // the room button did repeat the link's search
    expect(el('results-section').classList.contains('hidden')).toBe(true);
  });

  it.each(['/', '/check'])('Back to %s keeps the page, also after a typed search that fails', async path => {
    await search('Bedok');
    await go(path);
    await search('zzzz');
    expect(alerts).toHaveLength(1);
    expect(el('results-section').classList.contains('hidden')).toBe(false);
  });

  it('a link that loads shows its page', async () => {
    await search('Bedok');
    await go('/district/11');
    expect(App.lastResolvedData.isDistrict).toBe(true);
    expect(el('results-section').classList.contains('hidden')).toBe(false);
  });
});

describe('Check My Price', () => {
  it.each([['fails', async () => { throw new Error('offline'); }], ['cannot be estimated', async () => ({ found: true, valuation: null })]])(
    'a /check link whose check %s is titled for its check, not the previous page', async (_, priced) => {
      API.getValuation = async p => (p.price ? priced() : VALUATION);
      await search('Bedok');
      ctx.document.title = 'Bedok HDB Resale Price';
      Object.assign(ctx.location, { pathname: '/check/460001', search: '?price=685000' });
      await App.handleUrlRoute();
      await flush();
      expect(ctx.document.title).toMatch(/685,000.*Blk 1 BEDOK NORTH ST 1/);
    });

  it.each(['?price=685000&fbclid=abc', '?utm_source=whatsapp&price=685k'])('a /check link written as "%s" adds no history entries either', async query => {
    API.getValuation = async p => (p.price ? { ...VALUATION, valuation: { price: p.price } } : VALUATION);
    App.renderValuationResult = () => {};
    Object.assign(ctx.location, { pathname: '/check/460001', search: query });
    await App.handleUrlRoute();
    await flush();
    expect(pushed).toEqual([]);
    expect(ctx.location.pathname + ctx.location.search).toBe('/check/460001?price=685000');
  });

  it('a /check link for an address that is not an HDB block is replaced by the page it opens', async () => {
    Object.assign(ctx.location, { pathname: '/check/467360', search: '?price=600000' });
    await App.handleUrlRoute();
    await flush();
    expect(pushed).toEqual([]);
    expect(ctx.location.pathname).not.toBe('/check/467360');
  });

  it('a /check link that opens nothing is not replaced by the next typed search', async () => {
    API.resolve = async () => { throw new Error('offline'); };
    Object.assign(ctx.location, { pathname: '/check/460001', search: '?price=600000' });
    await App.handleUrlRoute();
    await flush();
    API.resolve = async () => ({ resolved: true, type: 'hdb', town: 'BEDOK' });
    await search('Bedok');
    expect(pushed).toEqual(['/hdb/bedok']);
  });

  it('a /check link with a price out of range is not titled by the check before it', async () => {
    App.showToast = () => {};
    Object.assign(ctx.location, { pathname: '/check/460001', search: '?price=30000' });
    ctx.document.title = 'Is $800,000 fair for Blk 1 BEDOK NORTH ST 1? | WorthIt';
    await App.handleUrlRoute();
    await flush();
    expect(ctx.document.title).toBe('Check My Price | WorthIt');
  });

  it.each(['', '?price=abc'])('a /check link with price "%s" becomes its /postal page, so Back leaves it', async query => {
    Object.assign(ctx.location, { pathname: '/check/460001', search: query });
    await App.handleUrlRoute();
    await flush();
    expect(pushed).toEqual([]);
    expect(ctx.location.pathname + ctx.location.search).toBe('/postal/460001');
  });

  it('a /check link, and a room button on it, add no history entries', async () => {
    API.getValuation = async p => (p.price ? { ...VALUATION, valuation: { price: p.price } } : VALUATION);
    App.renderValuationResult = () => {};
    Object.assign(ctx.location, { pathname: '/check/460001', search: '?price=685000' });
    await App.handleUrlRoute();
    await flush();
    await App._pressRoomButton('4 ROOM');
    await flush();
    expect(pushed).toEqual([]);
    expect(ctx.location.pathname + ctx.location.search).toBe('/check/460001?price=685000');
  });

  it.each([['fails', true], ['works', false]])('an older check that %s late leaves the newer result alone', async (_, fails) => {
    const slow = deferred();
    API.getValuation = async p => {
      if (p.price === 800000) { await slow.promise; if (fails) throw new Error('offline'); }
      return p.price ? { ...VALUATION, valuation: { price: p.price } } : VALUATION;
    };
    App.renderValuationResult = v => { el('val-result').innerHTML = `RESULT FOR ${v.price}`; };
    await search('460001');
    await flush();
    el('val-price-input').value = '800000';
    const older = App.submitValuation();
    el('val-price-input').value = '700000';
    await App.submitValuation();
    slow.resolve(); await older;
    expect(el('val-result').innerHTML).toBe('RESULT FOR 700000');
    expect(pushed.at(-1)).toBe('/check/460001?price=700000');
  });

  it('a check that fails says so in the card, in place of the previous result', async () => {
    API.getValuation = async p => (p.price ? { ...VALUATION, valuation: {} } : VALUATION);
    App.renderValuationResult = () => { el('val-result').innerHTML = 'RESULT FOR 500000'; el('val-result').classList.remove('hidden'); };
    await search('460001', { checkPrice: 500000 });
    await flush();
    expect(el('val-result').innerHTML).toBe('RESULT FOR 500000');
    API.getValuation = async () => { throw new Error('offline'); };
    el('val-price-input').value = '600000';
    await App.submitValuation();
    expect(el('val-result').innerHTML).not.toContain('500000');
    expect(el('val-result').innerHTML).toMatch(/failed/i);
    expect(el('val-result').classList.contains('hidden')).toBe(false);
  });
});
