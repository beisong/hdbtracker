'use strict';
// What ends up on the map: a fake Leaflet records every marker with its style and popup
const vm = require('vm');
const fs = require('fs');
const path = require('path');

const read = f => fs.readFileSync(path.join(__dirname, '../../public/js', f), 'utf8');
let App, TransactionMap, markers;

beforeEach(() => {
  markers = [];
  const layer = (at, style) => {
    const m = { at, style, addTo: () => m, bindPopup: html => { m.popup = html; return m; }, bringToFront() {}, bringToBack() {}, setStyle() {}, openPopup() {}, closePopup() {} };
    markers.push(m);
    return m;
  };
  const el = { textContent: '', style: {}, classList: { contains: () => false, add() {}, remove() {}, toggle() {} }, addEventListener() {} };
  const ctx = vm.createContext({
    Charts: { renderTrendChart() {}, renderDistributionChart() {} }, API: { getNearbyHDB: async () => ({}) },
    console, setTimeout: () => 0, clearTimeout, URLSearchParams, navigator: {}, location: { pathname: '/', search: '' },
    fetch: async () => ({ ok: false }),
    localStorage: { getItem: () => null, setItem() {} },
    document: { documentElement: el, getElementById: () => el, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: () => ({ ...el }) },
    L: {
      map: () => { const m = { setView: () => m, on() {}, off() {}, remove() {}, removeLayer() {}, fitBounds() {}, getBounds: () => ({ extend() {} }) }; return m; },
      tileLayer: () => ({ addTo() { return this; }, bringToBack() {} }),
      circleMarker: layer, marker: layer, divIcon: () => ({}), polyline: () => ({ bindTooltip() { return this; }, addTo() { return this; } }),
    },
  });
  ctx.window = ctx;
  ctx.innerWidth = 1280;
  vm.runInContext(read('map.js') + '\nglobalThis.TransactionMap = TransactionMap;', ctx);
  vm.runInContext(read('app.js') + '\nglobalThis.App = App;', ctx);
  ({ App, TransactionMap } = ctx);
});

const sale = (block, psm, extra = {}) => ({
  block, street_name: 'KEW CRESCENT', month: '2025-05', flat_type: 'TERRACE', resale_price: psm * 100, price_per_sqm: psm,
  floor_area_sqm: 100, remaining_lease_years: null, is_private: true, lat: 1.3 + psm / 1e6, lng: 103.9, ...extra,
});
const colourOf = block => markers.find(m => m.popup?.includes(`>${block} `)).style.fillColor;
const BLUE = 'rgb(96, 165, 250)'; // exactly the median

describe('deal colours', () => {
  const freehold = [18000, 19000, 20000, 21000, 22000].map((psm, i) => sale(`F${i}`, psm, { is_freehold: true }));
  const oldLease = [8000, 9000, 10000, 11000, 12000].map((psm, i) => sale(`L${i}`, psm, { remaining_lease_years: 50 }));

  it('compares freehold homes with freehold homes, not with old leases', () => {
    TransactionMap.render([...freehold, ...oldLease], null);
    expect(colourOf('F2')).toBe(BLUE);
    expect(colourOf('L2')).toBe(BLUE);
  });

  it('does not count homes with an unknown lease as old or as freehold', () => {
    const unknown = [30000, 31000, 32000, 33000, 34000].map((psm, i) => sale(`U${i}`, psm, { is_freehold: false }));
    TransactionMap.render([...freehold, ...oldLease, ...unknown], null);
    for (const block of ['F2', 'L2', 'U2']) expect(colourOf(block), block).toBe(BLUE);
  });
});

describe('an old lease is not a deal just for being old', () => {
  // Five new 4-room flats at $10,000/sqm; two 50-year-old leases at $7,000 are too few for a group of their own
  const hdb = (block, psm, lease) => sale(block, psm, { flat_type: '4 ROOM', is_private: false, remaining_lease_years: lease });
  const sales = [...[1, 2, 3, 4, 5, 6].map(i => hdb(`N${i}`, 10000, 90)), hdb('O1', 7000, 50), hdb('O2', 7000, 50)];
  const FAIR = ['#60a5fa', BLUE]; // no comparison to make: shown as fair

  it('on the map of a search', () => {
    TransactionMap.render(sales, null);
    expect(FAIR).toContain(colourOf('O1'));
  });

  it('nor an HDB flat for being cheaper than condos of the same lease', () => {
    const condos = [1, 2, 3, 4, 5].map(i => sale(`C${i}`, 20000 + i, { remaining_lease_years: 50 }));
    TransactionMap.render([...condos, hdb('O1', 7000, 50)], null);
    expect(FAIR).toContain(colourOf('O1'));
  });

  it('among nearby HDB blocks', () => {
    TransactionMap.render([], null);
    TransactionMap.addNearbyHDB(sales);
    expect(FAIR).toContain(markers.find(m => m.popup?.includes('🏠 O1 ')).style.fillColor);
  });

  it('among nearby private projects', () => {
    const project = (name, avg_psm, lease, tenure = '99-YR LEASEHOLD') => ({ project: name, street_name: 'KEW CRESCENT', latitude: 1.3 + avg_psm / 1e6,
      longitude: 103.9, district: '16', market_segment: 'OCR', tx_count: 3, avg_price: 1, avg_psm,
      recent_transactions: [{ month: '2025-05', property_type: 'CONDOMINIUM', price_per_sqm: avg_psm, remaining_lease_years: lease, tenure, floor_area_sqm: 100, resale_price: 1 }] });
    TransactionMap.render([], null);
    TransactionMap.addNearbyProjects([...[1, 2, 3, 4, 5].map(i => project(`NEW ${i}`, 20000 + i, 97)), project('OLD TOWERS', 12000, 54)], null);
    expect(FAIR).toContain(markers.find(m => m.popup?.includes('OLD TOWERS')).style.fillColor);
  });
});

describe('address keys', () => {
  it('a sale without a street gets the key the table uses', () => {
    TransactionMap.render([sale('100', 5000, { street_name: null }), sale('200', 5000, { street_name: undefined })], null);
    expect(Object.keys(TransactionMap.addressMarkers)).toEqual(['100', '200']);
    expect(markers.some(m => /undefined|null/i.test(m.popup || ''))).toBe(false);
  });

  it('nearby HDB blocks too', () => {
    TransactionMap.render([], null);
    TransactionMap.addNearbyHDB([sale('100', 5000, { street_name: null })]);
    expect(markers.at(-1).popup).toContain('🏠 100<');
  });
});

describe('nearby private projects', () => {
  const nearby = (project, street_name, latitude) => ({ project, street_name, latitude, longitude: 103.9, district: '16', market_segment: 'OCR', tx_count: 3, avg_price: 4000000, avg_psm: 20000, recent_transactions: [] });

  it('unnamed sales show their street, never URA\'s placeholder name', () => {
    TransactionMap.render([], null);
    TransactionMap.addNearbyProjects([
      nearby('LANDED HOUSING DEVELOPMENT', 'KEW CRESCENT', 1.31), nearby('LANDED HOUSING DEVELOPMENT', 'JALAN CHEMPAKA KUNING', 1.32),
      nearby('RESIDENTIAL APARTMENTS', 'KEW CRESCENT', 1.33), nearby('SKY HABITAT', 'BISHAN ST 21', 1.34),
    ], null);
    const popups = markers.map(m => m.popup);
    expect(popups).toHaveLength(4);
    expect(popups.join()).not.toMatch(/LANDED HOUSING DEVELOPMENT|RESIDENTIAL APARTMENTS/);
    expect(popups[0].match(/KEW CRESCENT/g)).toHaveLength(1);
    expect(popups[1]).toContain('🏢 JALAN CHEMPAKA KUNING');
    expect(popups[3]).toContain('🏢 SKY HABITAT');
    expect(popups[3]).toContain('BISHAN ST 21 · D16');
  });

  it('markers on different streets do not replace each other', () => {
    TransactionMap.render([], null);
    TransactionMap.addNearbyProjects([nearby('LANDED HOUSING DEVELOPMENT', 'KEW CRESCENT', 1.31), nearby('LANDED HOUSING DEVELOPMENT', 'JALAN CHEMPAKA KUNING', 1.32)], null);
    expect(Object.keys(TransactionMap.addressMarkers)).toHaveLength(2);
  });
});

// Through the page's own code: what it hands to the map matters as much as what the map does with it
describe('a project on two streets', () => {
  const ALPHA = { lat: 1.385, lng: 103.825 }, ZETA = { lat: 1.39, lng: 103.83 };
  const twin = (street_name, spot, month = '2025-05') => ({ property_type: 'CONDOMINIUM', street_name, month, resale_price: 1e6, price_per_sqm: 10000, floor_area_sqm: 100, tenure: '', ...spot });
  const show = (sales, building = {}, positions = [ZETA, ALPHA]) => App._showPrivateProject({
    project: { project: 'TWIN COURT', street_name: 'ZETA ROAD', district: '26', total_transactions: 4 }, coordinates: positions[0],
    street_positions: positions, prices_by_type: [], price_percentiles: {}, trend_data: [], recent_transactions: sales,
    price_trend: { direction: 'stable', '6m_change': 0, '1y_change': 0, '3y_change': 0 },
  }, '', building.lat, building.lng);
  const at = m => ({ lat: m.at[0], lng: m.at[1] });
  const onAlpha = { lat: 1.3852, lng: 103.8251 }; // a building there

  beforeEach(() => {
    for (const f of ['populateTypeFilter', 'applyTransactionFilters', 'updateSeoForSearch', '_onResultsShown', '_renderPrivateTypeCards', 'track']) App[f] = () => {};
  });

  it('the pin holds the sales of its street, the other street gets a private marker', () => {
    show([twin('ALPHA LANE', ALPHA), twin('ZETA ROAD', ZETA), twin('ZETA ROAD', ZETA)]);
    expect(markers.map(at)).toEqual([ALPHA, ZETA]);
    expect(markers[0].popup).toContain('TWIN COURT ALPHA LANE');
    expect(markers[0].style.color).toBe('#a855f7'); // purple ring, like private sales elsewhere
    expect(markers[1].popup).toContain('2 transactions');
  });

  it('opened by a postal code, the pin at the building takes the sales of the street it stands on', () => {
    show([twin('ALPHA LANE', ALPHA), twin('ZETA ROAD', ZETA), twin('ZETA ROAD', ZETA)], onAlpha);
    expect(markers.map(at)).toEqual([ZETA, onAlpha]);
    expect(markers[0].popup).toContain('2 transactions');
    expect(markers[1].popup).toContain('1 transaction<');
  });

  it.each([['its own page', {}, ZETA], ['a postal code', { lat: 1.3902, lng: 103.8301 }, { lat: 1.3902, lng: 103.8301 }]])(
    'opened by %s, sales without a position join those of its street on the pin', (_, building, pin) => {
      show([twin('ZETA ROAD', ZETA), twin('SIDE ROAD', {}, '2024-01'), twin(null, {}, '2023-01')], building, [ZETA]);
      expect(markers.map(at)).toEqual([pin]);
      expect(markers[0].popup).toContain('3 transactions');
    });

  it('when only the other street sold lately, its sales are not put on the pin', () => {
    show([twin('ALPHA LANE', ALPHA)]);
    expect(markers.map(at)).toEqual([ALPHA, ZETA]);
    expect(markers[1].popup).not.toContain('transaction');
  });
});
