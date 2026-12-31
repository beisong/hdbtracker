'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');

// Minimal stubs so app.js and map.js don't throw on load
function makeBrowserContext() {
  const mockEl = () => ({
    classList: { contains: () => false, add: () => {}, remove: () => {} },
    addEventListener: () => {},
    style: {},
    textContent: '',
    value: '',
    querySelectorAll: () => [],
    querySelector: () => null,
  });

  const ctx = {
    // Browser globals
    window: null,
    document: {
      documentElement: { classList: { contains: () => false, add: () => {}, remove: () => {} } },
      getElementById: () => mockEl(),
      querySelector: () => mockEl(),
      querySelectorAll: () => [],
      addEventListener: () => {},
      title: '',
      head: { querySelector: () => null, appendChild: () => {} },
    },
    navigator: { share: undefined, clipboard: { writeText: () => Promise.resolve() } },
    localStorage: { getItem: () => null, setItem: () => {} },
    history: { pushState: () => {}, replaceState: () => {} },
    location: { href: 'http://localhost/', pathname: '/', search: '' },
    gtag: () => {},
    // Third-party libs (stub them out)
    L: {
      map: () => ({ on: () => {}, setView: () => {}, addLayer: () => {} }),
      tileLayer: () => ({ addTo: () => {} }),
      circleMarker: () => ({ addTo: () => {}, bindPopup: () => {}, on: () => {}, setStyle: () => {}, setRadius: () => {} }),
      layerGroup: () => ({ addTo: () => {}, clearLayers: () => {} }),
      markerClusterGroup: () => ({ addLayer: () => {}, addTo: () => {} }),
      polyline: () => ({ addTo: () => {} }),
      CircleMarker: function() {},
    },
    Chart: function() { return { destroy: () => {}, update: () => {} }; },
    API: {
      getStatus: () => Promise.resolve({}),
      getTowns: () => Promise.resolve({ towns: [], districts: [] }),
    },
    Charts: {
      initDefaults: () => {},
      renderTrendChart: () => {},
      renderDistributionChart: () => {},
      rerender: () => {},
    },
    // Vitest can see console
    console,
    // Needed by app.js
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    Promise: Promise,
    Set: Set,
    Map: Map,
    Array: Array,
    Object: Object,
    Math: Math,
    Date: Date,
    JSON: JSON,
    parseInt: parseInt,
    parseFloat: parseFloat,
    isNaN: isNaN,
    Number: Number,
    String: String,
    Boolean: Boolean,
    RegExp: RegExp,
    Error: Error,
  };
  ctx.window = ctx;
  return ctx;
}

let App, TransactionMap, MrtNearest, ctx;

beforeAll(() => {
  ctx = vm.createContext(makeBrowserContext());

  // Load map.js — append globalThis assignment to expose const TransactionMap
  const mapSrc = fs.readFileSync(path.join(__dirname, '../../public/js/map.js'), 'utf8');
  vm.runInContext(mapSrc + '\nglobalThis.TransactionMap = TransactionMap; globalThis.MrtNearest = MrtNearest; globalThis.MrtOverlay = MrtOverlay;', ctx);
  TransactionMap = ctx.TransactionMap;
  MrtNearest = ctx.MrtNearest;

  // Load app.js — append globalThis assignment to expose const App
  const appSrc = fs.readFileSync(path.join(__dirname, '../../public/js/app.js'), 'utf8');
  vm.runInContext(appSrc + '\nglobalThis.App = App;', ctx);
  App = ctx.App;
});

// ─── App.formatNumber ──────────────────────────────────────────────────────
describe('App.formatNumber', () => {
  it('returns "--" for null', () => expect(App.formatNumber(null)).toBe('--'));
  it('returns "--" for undefined', () => expect(App.formatNumber(undefined)).toBe('--'));
  it('formats 500000 with commas', () => expect(App.formatNumber(500000)).toBe('500,000'));
  it('rounds 1234.7 to 1235', () => expect(App.formatNumber(1234.7)).toBe('1,235'));
  it('formats 0 as "0"', () => expect(App.formatNumber(0)).toBe('0'));
});

// ─── App.btoPriceRange ─────────────────────────────────────────────────────
describe('App.btoPriceRange', () => {
  it('shows both ends', () => expect(App.btoPriceRange({ price_min: 164000, price_max: 201000 })).toBe('$164,000–$201,000'));
  it('shows one price when both ends match', () => expect(App.btoPriceRange({ price_min: 164000, price_max: 164000 })).toBe('$164,000'));
  it('shows "From" when only the lowest price is known', () => expect(App.btoPriceRange({ price_min: 164000, price_max: null })).toBe('From $164,000'));
  it('shows "Up to" when only the highest price is known', () => expect(App.btoPriceRange({ price_min: null, price_max: 201000 })).toBe('Up to $201,000'));
  it('is null when neither is', () => expect(App.btoPriceRange({ price_min: null, price_max: null })).toBeNull());
});

// ─── API.getSeoMetadata ────────────────────────────────────────────────────
describe('API.getSeoMetadata', () => {
  it('asks for head fields only, not the whole bot page', async () => {
    const urls = [];
    const apiCtx = vm.createContext({
      window: {}, URLSearchParams, console,
      fetch: async url => { urls.push(url); return { ok: true, json: async () => ({}) }; },
    });
    const src = fs.readFileSync(path.join(__dirname, '../../public/js/api.js'), 'utf8');
    vm.runInContext(src + '\nglobalThis.API = API;', apiCtx);
    await apiCtx.API.getSeoMetadata('/hdb/bedok');
    expect(urls[0]).toMatch(/\/api\/seo\/metadata\?route=%2Fhdb%2Fbedok&head=1$/);
  });
});

// ─── App.formatMonth ──────────────────────────────────────────────────────
describe('App.formatMonth', () => {
  it('returns "--" for null', () => expect(App.formatMonth(null)).toBe('--'));
  it('returns "--" for empty string', () => expect(App.formatMonth('')).toBe('--'));
  it('formats Jan 2025', () => expect(App.formatMonth('2025-01')).toBe('Jan 2025'));
  it('formats Dec 2024', () => expect(App.formatMonth('2024-12')).toBe('Dec 2024'));
  it('formats Jun 2023', () => expect(App.formatMonth('2023-06')).toBe('Jun 2023'));
});

// ─── App.estimateBedrooms ─────────────────────────────────────────────────
describe('App.estimateBedrooms', () => {
  it('returns "--" for null area', () => expect(App.estimateBedrooms(null, 'APARTMENT')).toBe('--'));
  it('returns "--" for NaN area', () => expect(App.estimateBedrooms('abc', 'APARTMENT')).toBe('--'));
  it('Studio for area < 45', () => expect(App.estimateBedrooms(40, 'APARTMENT')).toBe('Studio'));
  it('1-bed for area 45-64', () => expect(App.estimateBedrooms(60, 'CONDOMINIUM')).toBe('1-bed'));
  it('2-bed for area 65-84', () => expect(App.estimateBedrooms(80, 'APARTMENT')).toBe('2-bed'));
  it('3-bed for area 85-109', () => expect(App.estimateBedrooms(100, 'CONDOMINIUM')).toBe('3-bed'));
  it('Penthouse for area >= 180', () => expect(App.estimateBedrooms(200, 'APARTMENT')).toBe('Penthouse'));
  // Landed path
  it('2-bed for landed area < 100', () => expect(App.estimateBedrooms(90, 'TERRACE')).toBe('2-bed'));
  it('3-bed for landed area 100-149', () => expect(App.estimateBedrooms(120, 'SEMI-DETACHED')).toBe('3-bed'));
  it('5-bed for landed area 200-299', () => expect(App.estimateBedrooms(250, 'DETACHED')).toBe('5-bed'));
});

// ─── App.leaseBucket ──────────────────────────────────────────────────────
// Regression: freehold (null remaining lease) used to be treated as 0y → "Short (< 60y)".
describe('App.leaseBucket', () => {
  it('freehold → freehold, not short', () =>
    expect(App.leaseBucket({ is_freehold: true, remaining_lease_years: null })).toBe('freehold'));
  it('999-yr leasehold is not freehold → fresh', () =>
    expect(App.leaseBucket({ is_freehold: false, remaining_lease_years: 840 })).toBe('fresh'));
  it('unknown lease matches no bucket', () =>
    expect(App.leaseBucket({ is_freehold: false, remaining_lease_years: null })).toBe(null));
  it('HDB rows (no is_freehold) use the numeric lease', () => {
    expect(App.leaseBucket({ remaining_lease_years: 8 })).toBe('short');
    expect(App.leaseBucket({ remaining_lease_years: 0 })).toBe('short');
    expect(App.leaseBucket({ remaining_lease_years: 60 })).toBe('med');
    expect(App.leaseBucket({ remaining_lease_years: 80 })).toBe('long');
    expect(App.leaseBucket({ remaining_lease_years: 95 })).toBe('fresh');
  });
});

// ─── App.compareLease ─────────────────────────────────────────────────────
// Regression: lease sorts used `remaining_lease_years || 0`, so freehold (shown as ∞) sorted as
// the shortest lease, and unknown-lease rows ("--") crowded the top of "Short → Long".
describe('App.compareLease', () => {
  const freeholdOld = { id: 'fh-old', is_freehold: true, remaining_lease_years: null, month: '2025-01' };
  const freeholdNew = { id: 'fh-new', is_freehold: true, remaining_lease_years: null, month: '2026-09' };
  const lease999 = { id: '999', is_freehold: false, remaining_lease_years: 858, month: '2026-01' };
  const lease80 = { id: '80', is_freehold: false, remaining_lease_years: 80, month: '2026-02' };
  const hdb60 = { id: 'hdb60', remaining_lease_years: 60.5, month: '2026-03' };
  const unknown = { id: 'unknown', is_freehold: false, remaining_lease_years: null, month: '2026-10' };
  const rows = [unknown, hdb60, freeholdOld, lease80, freeholdNew, lease999];
  const order = dir => [...rows].sort((a, b) => App.compareLease(a, b, dir)).map(t => t.id);

  it('Long → Short: freehold first (newest first), 999-yr next, unknown last', () =>
    expect(order(-1)).toEqual(['fh-new', 'fh-old', '999', '80', 'hdb60', 'unknown']));
  it('Short → Long: shortest first, freehold after 999-yr, unknown still last', () =>
    expect(order(1)).toEqual(['hdb60', '80', '999', 'fh-new', 'fh-old', 'unknown']));
  it('two unknown leases tie-break newest first', () =>
    expect(App.compareLease({ ...unknown, month: '2025-01' }, unknown, 1)).toBeGreaterThan(0));
});

// ─── TransactionMap.getLeaseTier ──────────────────────────────────────────
describe('TransactionMap.getLeaseTier', () => {
  it('≥95 years → "fresh"', () => expect(TransactionMap.getLeaseTier(99)).toBe('fresh'));
  it('exactly 95 → "fresh"', () => expect(TransactionMap.getLeaseTier(95)).toBe('fresh'));
  it('94 → "newer"', () => expect(TransactionMap.getLeaseTier(94)).toBe('newer'));
  it('≥75 → "newer"', () => expect(TransactionMap.getLeaseTier(80)).toBe('newer'));
  it('exactly 75 → "newer"', () => expect(TransactionMap.getLeaseTier(75)).toBe('newer'));
  it('74 → "older"', () => expect(TransactionMap.getLeaseTier(74)).toBe('older'));
  it('0 → "older"', () => expect(TransactionMap.getLeaseTier(0)).toBe('older'));
});

// ─── TransactionMap.shortType ─────────────────────────────────────────────
describe('TransactionMap.shortType', () => {
  it('"CONDOMINIUM" → "Condo/Apt"', () => expect(TransactionMap.shortType('CONDOMINIUM')).toBe('Condo/Apt'));
  it('"APARTMENT" → "Condo/Apt"', () => expect(TransactionMap.shortType('APARTMENT')).toBe('Condo/Apt'));
  it('"3 ROOM" → "3RM"', () => expect(TransactionMap.shortType('3 ROOM')).toBe('3RM'));
  it('"EXECUTIVE" → "Exec"', () => expect(TransactionMap.shortType('EXECUTIVE')).toBe('Exec'));
  it('"EXECUTIVE CONDOMINIUM" → "EC"', () => expect(TransactionMap.shortType('EXECUTIVE CONDOMINIUM')).toBe('EC'));
  it('"SEMI-DETACHED" → "Semi-D"', () => expect(TransactionMap.shortType('SEMI-DETACHED')).toBe('Semi-D'));
  it('unknown type returned as-is', () => expect(TransactionMap.shortType('UNKNOWN TYPE')).toBe('UNKNOWN TYPE'));
  it('empty string returned as-is', () => expect(TransactionMap.shortType('')).toBe(''));
});

// ─── TransactionMap.getValueStyle ─────────────────────────────────────────
describe('TransactionMap.getValueStyle', () => {
  it('medianPsm=0 → default blue, radius 7', () => {
    const s = TransactionMap.getValueStyle(5000, 0);
    expect(s.color).toBe('#60a5fa');
    expect(s.radius).toBe(7);
  });

  it('ratio=1.0 (fair) → blue-ish color', () => {
    const s = TransactionMap.getValueStyle(5000, 5000);
    // Blue: rgb(96, 165, 250)
    expect(s.color).toBe('rgb(96, 165, 250)');
  });

  it('ratio < 0.70 (great deal) → fully green', () => {
    const s = TransactionMap.getValueStyle(3000, 5000); // ratio=0.6, clamped to 0.70 → t=0 → pure green
    expect(s.color).toBe('rgb(34, 197, 94)');
    expect(s.radius).toBeGreaterThanOrEqual(8); // big marker for good deal
  });

  it('ratio > 1.30 (overpriced) → fully red', () => {
    const s = TransactionMap.getValueStyle(8000, 5000); // ratio=1.6, clamped to 1.30 → t=1 → pure red
    expect(s.color).toBe('rgb(239, 68, 68)');
    expect(s.radius).toBeLessThanOrEqual(6); // small marker for overpriced
  });

  it('radius is always in range [5, 9]', () => {
    for (const ratio of [0.5, 0.7, 0.85, 1.0, 1.15, 1.30, 1.5]) {
      const s = TransactionMap.getValueStyle(5000 * ratio, 5000);
      expect(s.radius).toBeGreaterThanOrEqual(5);
      expect(s.radius).toBeLessThanOrEqual(9);
    }
  });
});

// ─── App.sqmToSqft ────────────────────────────────────────────────────────
describe('App.sqmToSqft', () => {
  it('returns "--" for null', () => expect(App.sqmToSqft(null)).toBe('--'));
  it('returns "--" for 0', () => expect(App.sqmToSqft(0)).toBe('--'));
  it('converts 100 sqm to 1076 sqft', () => expect(App.sqmToSqft(100)).toBe(1076));
  it('converts 65 sqm to 700 sqft', () => expect(App.sqmToSqft(65)).toBe(700));
  it('converts string input', () => expect(App.sqmToSqft('90')).toBe(969));
});

// ─── App.psmToPsf ─────────────────────────────────────────────────────────
describe('App.psmToPsf', () => {
  it('returns null for null', () => expect(App.psmToPsf(null)).toBeNull());
  it('returns null for 0', () => expect(App.psmToPsf(0)).toBeNull());
  it('converts 10764 psm to 1000 psf', () => expect(App.psmToPsf(10764)).toBe(1000));
  it('converts 5000 psm to 465 psf', () => expect(App.psmToPsf(5000)).toBe(465));
  it('converts string input', () => expect(App.psmToPsf('10764')).toBe(1000));
});

// ─── TransactionMap.load plots only transactions that carry coords ─────────
describe('TransactionMap.load — no geocoding fallback', () => {
  it('renders only transactions with lat/lng and never calls the network', async () => {
    let rendered = null;
    const origRender = TransactionMap.render;
    TransactionMap.render = (markerData) => { rendered = markerData; };
    try {
      const txs = [
        { block: '1', street_name: 'A ST', lat: 1.3, lng: 103.8 },
        { block: '2', street_name: 'B ST' },
        { block: '3', street_name: 'C ST', lat: 1.31, lng: 103.81 },
      ];
      await TransactionMap.load(txs, {});
      expect(rendered.map(t => t.block)).toEqual(['1', '3']);
    } finally {
      TransactionMap.render = origRender;
    }
  });
});

describe('TransactionMap.isSearchedBlock', () => {
  const at = address => ({ address });
  it('matches only the exact searched block', () => {
    const r = at('10 LOR 7 TOA PAYOH SINGAPORE 310010');
    expect(TransactionMap.isSearchedBlock('10 LOR 7 TOA PAYOH', r)).toBe(true);
    expect(TransactionMap.isSearchedBlock('10A LOR 7 TOA PAYOH', r)).toBe(false);
    expect(TransactionMap.isSearchedBlock('1 BEDOK ST 1', at('1 BEDOK ST 11 SINGAPORE 460001'))).toBe(false);
  });
  it('is false for town and station searches', () => {
    expect(TransactionMap.isSearchedBlock('10 LOR 7 TOA PAYOH', { town: 'TOA PAYOH' })).toBe(false);
    expect(TransactionMap.isSearchedBlock('10 LOR 7 TOA PAYOH', undefined)).toBe(false);
  });
});

describe('TransactionMap.addNearbyHDB — pre-attached coords (no geocoding)', () => {
  // Transactions carry lat/lng from the server.
  function makeTx(i) {
    return {
      block: String(i + 1), street_name: `STREET ${Math.floor(i / 5) + 1}`,
      month: '2025-01', resale_price: 500000, price_per_sqm: 5000,
      flat_type: '4 ROOM', floor_area_sqm: 90, storey_range: '07 TO 09',
      lat: 1.3 + i * 0.0001, lng: 103.8 + i * 0.0001,
    };
  }

  it('uses coords attached to transactions', () => {
    TransactionMap.map = { on: () => {}, setView: () => {}, addLayer: () => {}, getBounds: () => ({ extend: () => {} }), fitBounds: () => {} };
    const transactions = Array.from({ length: 10 }, (_, i) => makeTx(i));
    expect(() => TransactionMap.addNearbyHDB(transactions)).not.toThrow();
  });

  it('caps at 200 transactions even when given more', () => {
    const addedMarkers = [];
    TransactionMap.map = {
      on: () => {}, setView: () => {}, addLayer: () => {},
      getBounds: () => ({ extend: () => {} }), fitBounds: () => {},
    };
    // Patch circleMarker to count how many markers are created
    const origCircleMarker = ctx.L.circleMarker;
    ctx.L.circleMarker = (...args) => {
      const m = origCircleMarker(...args);
      addedMarkers.push(m);
      return m;
    };
    // 250 transactions, all with coords
    const transactions = Array.from({ length: 250 }, (_, i) => makeTx(i));
    TransactionMap.addNearbyHDB(transactions);
    ctx.L.circleMarker = origCircleMarker;
    // At most 200 transactions fed into address groups → at most 200 markers
    expect(addedMarkers.length).toBeLessThanOrEqual(200);
  });
});

// ─── App.parsePrice ──────────────────────────────────────────────────────
describe('App.parsePrice', () => {
  it('parses a plain number', () => expect(App.parsePrice('685000')).toBe(685000));
  it('parses commas and dollar sign', () => expect(App.parsePrice('$685,000')).toBe(685000));
  it('parses k shorthand', () => expect(App.parsePrice('685k')).toBe(685000));
  it('parses decimal k shorthand', () => expect(App.parsePrice('685.5k')).toBe(685500));
  it('parses m shorthand', () => expect(App.parsePrice('0.685m')).toBe(685000));
  it('is case-insensitive and ignores spaces', () => expect(App.parsePrice(' 685 K ')).toBe(685000));
  it('returns null for empty input', () => expect(App.parsePrice('')).toBe(null));
  it('returns null for garbage', () => expect(App.parsePrice('abc')).toBe(null));
  it('returns null for zero/negative', () => expect(App.parsePrice('-5')).toBe(null));
});

// ─── App.parseCompareRoute / buildComparePath ─────────────────────────────
describe('App.parseCompareRoute', () => {
  it('parses a two-town comparison in URL order', () => {
    const r = App.parseCompareRoute('/compare/tampines-vs-bedok');
    expect([...r.slugs]).toEqual(['tampines', 'bedok']);
    expect(r.flatType).toBeNull();
  });
  it('parses three towns with a flat type', () => {
    const r = App.parseCompareRoute('/compare/tampines-vs-bedok-vs-toa-payoh/4-room');
    expect([...r.slugs]).toEqual(['tampines', 'bedok', 'toa-payoh']);
    expect(r.ftSlug).toBe('4-room');
    expect(r.flatType).toBe('4 ROOM');
  });
  it('keeps hyphenated town slugs intact', () => {
    const r = App.parseCompareRoute('/compare/kallang-whampoa-vs-ang-mo-kio/5-room');
    expect([...r.slugs]).toEqual(['kallang-whampoa', 'ang-mo-kio']);
    expect(r.flatType).toBe('5 ROOM');
  });
  it.each([
    '/compare/bedok',
    '/compare/bedok-vs-bedok',
    '/compare/a-vs-b-vs-c-vs-d',
    '/compare/bedok-vs-tampines/6-room',
    '/compare/bedok-vs-tampines/executive', // retired: Executive is part of 5 Room+
    '/compare/bedok-vs-',
    '/compare/',
    '/hdb/bedok',
    '',
  ])('returns null for %s', (p) => expect(App.parseCompareRoute(p)).toBeNull());
});

describe('App.buildComparePath', () => {
  it('sorts towns alphabetically so both orders share one URL', () => {
    expect(App.buildComparePath(['TAMPINES', 'BEDOK'])).toBe('/compare/bedok-vs-tampines');
    expect(App.buildComparePath(['BEDOK', 'TAMPINES'])).toBe('/compare/bedok-vs-tampines');
  });
  it('appends the flat-type slug and slugifies punctuation', () => {
    expect(App.buildComparePath(['TOA PAYOH', 'KALLANG/WHAMPOA'], '5 ROOM')).toBe('/compare/kallang-whampoa-vs-toa-payoh/5-room');
  });
  it('round-trips through parseCompareRoute', () => {
    const r = App.parseCompareRoute(App.buildComparePath(['YISHUN', 'SEMBAWANG', 'WOODLANDS'], '5 ROOM'));
    expect([...r.slugs]).toEqual(['sembawang', 'woodlands', 'yishun']);
    expect(r.flatType).toBe('5 ROOM');
  });
});

// /compare/ deep link opened before /api/towns answers (cold API): wait, don't fall through
describe('handleUrlRoute — /compare/ waits for towns', () => {
  let saved, loads;
  beforeEach(() => {
    saved = { towns: App._towns, loaded: App._townsLoaded, ready: App._townsReady, load: App.loadCompare, path: ctx.location.pathname };
    loads = [];
    App.loadCompare = async (towns, ft) => { loads.push({ towns, ft }); };
  });
  afterEach(() => {
    Object.assign(App, { _towns: saved.towns, _townsLoaded: saved.loaded, _townsReady: saved.ready, loadCompare: saved.load });
    ctx.location.pathname = saved.path;
  });

  const pendingTowns = () => {
    let resolve;
    App._towns = [];
    App._townsLoaded = false;
    App._townsReady = new Promise(r => { resolve = r; });
    return () => { App._towns = ['BEDOK', 'TAMPINES']; App._townsLoaded = true; resolve(); };
  };

  it('routes to the comparison once towns arrive', async () => {
    const arrive = pendingTowns();
    ctx.location.pathname = '/compare/bedok-vs-tampines/4-room';
    const routing = App.handleUrlRoute();
    await Promise.resolve();
    expect(loads).toHaveLength(0);
    arrive();
    await routing;
    expect(loads).toEqual([{ towns: ['BEDOK', 'TAMPINES'], ft: '4 ROOM' }]);
  });

  it('drops the stale route if the URL changed while waiting', async () => {
    const arrive = pendingTowns();
    ctx.location.pathname = '/compare/bedok-vs-tampines';
    const routing = App.handleUrlRoute();
    ctx.location.pathname = '/';
    arrive();
    await routing;
    expect(loads).toHaveLength(0);
  });
});

// ─── App.init — non-fatal startup failures ─────────────────────────────────
describe('App.init — startup failures are non-fatal', () => {
  // A DOM stub that remembers elements by id and supports createElement/appendChild,
  // so the init notice can be found, clicked and removed.
  function makeInitContext({ pathname = '/', getStatus, getTowns }) {
    const base = makeBrowserContext();
    const byId = new Map();
    const makeEl = (id) => {
      const listeners = {};
      const el = {
        id: id || '',
        children: [],
        attrs: {},
        className: '',
        innerHTML: '',
        textContent: '',
        value: '',
        placeholder: '',
        style: {},
        dataset: {},
        classList: {
          _s: new Set(),
          contains(c) { return this._s.has(c); },
          add(c) { this._s.add(c); },
          remove(c) { this._s.delete(c); },
          toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); },
        },
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        click: () => (listeners.click || []).forEach(fn => fn({ preventDefault() {} })),
        setAttribute(k, v) { el.attrs[k] = v; },
        appendChild(child) {
          el.children.push(child);
          child.parentNode = el;
          if (child.id) byId.set(child.id, child);
          return child;
        },
        remove() {
          if (el.parentNode) el.parentNode.children = el.parentNode.children.filter(c => c !== el);
          if (byId.get(el.id) === el) byId.delete(el.id);
        },
        focus() {},
        scrollIntoView() {},
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      return el;
    };
    const body = makeEl('body');
    base.document = {
      documentElement: makeEl('html'),
      body,
      // Unknown ids are created on demand (the real page has them); the notice must be
      // added via appendChild before getElementById sees it.
      getElementById: (id) => {
        if (id === 'init-notice') return byId.get(id) || null;
        if (!byId.has(id)) byId.set(id, makeEl(id));
        return byId.get(id);
      },
      createElement: () => makeEl(),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      title: '',
      head: { querySelector: () => null, appendChild: () => {} },
    };
    base.location = { href: `http://localhost${pathname}`, pathname, search: '' };
    base.URLSearchParams = URLSearchParams;
    base.API = { ...base.API, getStatus, getTowns };
    base.MrtOverlay = { toggle: () => {} };
    base.addEventListener = () => {};
    base.innerWidth = 1024;
    base.window = base;
    const c = vm.createContext(base);
    const appSrc = fs.readFileSync(path.join(__dirname, '../../public/js/app.js'), 'utf8');
    vm.runInContext(appSrc + '\nglobalThis.App = App;', c);
    const app = c.App;
    app._initRetryDelayMs = 20;
    app.updateThemeIcons = () => {};
    app.search = vi.fn(() => Promise.resolve());
    return { app, doc: base.document };
  }

  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const STATUS = { total_transactions: 100, latest_month: '2026-09' };
  const TOWNS = { towns: ['BEDOK', 'ANG MO KIO'], districts: [] };

  it('getTowns rejects → overlay dismissed, retryable notice instead of full-screen error', async () => {
    const getTowns = vi.fn()
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce(TOWNS);
    const { app, doc } = makeInitContext({ getStatus: () => Promise.resolve(STATUS), getTowns });
    const showError = vi.spyOn(app, 'showError');

    await app.init();

    expect(showError).not.toHaveBeenCalled();
    const overlay = doc.getElementById('loading-overlay');
    expect(overlay.classList.contains('loading-fade-out')).toBe(true);
    expect(overlay.innerHTML).toBe('');
    const notice = doc.getElementById('init-notice');
    expect(notice).not.toBeNull();
    expect(notice.children.some(c => c.textContent === 'Retry')).toBe(true);

    // Automatic retry (~3s in production, shortened here) loads the towns and clears the notice
    await wait(60);
    expect(getTowns).toHaveBeenCalledTimes(2);
    expect(app._towns).toEqual(['BEDOK', 'ANG MO KIO']);
    expect(doc.getElementById('init-notice')).toBeNull();
  });

  it('/hdb/<town> opened before towns load waits for them, then routes once retry succeeds', async () => {
    const getTowns = vi.fn()
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce(TOWNS);
    const { app, doc } = makeInitContext({
      pathname: '/hdb/ang-mo-kio/4-room',
      getStatus: () => Promise.resolve(STATUS),
      getTowns,
    });

    const initDone = app.init();
    await wait(5);
    expect(app.search).not.toHaveBeenCalled(); // waiting, not falling through
    await initDone;

    expect(app.search).toHaveBeenCalledTimes(1);
    expect(doc.getElementById('search-input').value).toBe('Ang Mo Kio');
    expect(app.selectedFlatTypes.has('4 ROOM')).toBe(true);
  });

  it('Retry button re-fetches after the automatic retry also fails; dismiss removes the notice', async () => {
    const getStatus = vi.fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(STATUS);
    const getTowns = vi.fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(TOWNS);
    const { app, doc } = makeInitContext({ getStatus, getTowns });
    const showError = vi.spyOn(app, 'showError');

    await app.init();
    await wait(60); // auto-retry fails
    expect(getTowns).toHaveBeenCalledTimes(2);
    expect(showError).not.toHaveBeenCalled();

    const retryBtn = doc.getElementById('init-notice').children.find(c => c.textContent === 'Retry');
    retryBtn.click();
    await wait(10);
    expect(getTowns).toHaveBeenCalledTimes(3);
    expect(app._towns).toEqual(['BEDOK', 'ANG MO KIO']);
    expect(doc.getElementById('last-updated').textContent).toMatch(/^Data as of/);
    expect(doc.getElementById('init-notice')).toBeNull();
  });

  it('dismiss (×) removes the notice', async () => {
    const { app, doc } = makeInitContext({
      getStatus: () => Promise.reject(new Error('down')),
      getTowns: () => Promise.reject(new Error('down')),
    });
    app._initRetryDelayMs = 10000;
    await app.init();
    const notice = doc.getElementById('init-notice');
    notice.children.find(c => c.attrs['aria-label'] === 'Dismiss').click();
    expect(doc.getElementById('init-notice')).toBeNull();
  });

  it('still shows the full-screen error when the DB has no transactions', async () => {
    const { app } = makeInitContext({
      getStatus: () => Promise.resolve({ total_transactions: 0 }),
      getTowns: () => Promise.resolve(TOWNS),
    });
    const showError = vi.spyOn(app, 'showError').mockImplementation(() => {});
    await app.init();
    expect(showError).toHaveBeenCalledWith(expect.stringMatching(/No transaction data/));
  });
});

// ─── MrtNearest.nearestStation ────────────────────────────────────────────
describe('MrtNearest.nearestStation', () => {
  const stations = JSON.parse(fs.readFileSync(path.join(__dirname, '../../public/data/mrt_stations.json'), 'utf8'));

  it('returns null before stations are loaded / with no data', () => {
    expect(MrtNearest.nearestStation(1.35, 103.85, null)).toBeNull();
    expect(MrtNearest.nearestStation(1.35, 103.85, [])).toBeNull();
  });

  it('returns null for missing or non-numeric coords', () => {
    expect(MrtNearest.nearestStation(null, null, stations)).toBeNull();
    expect(MrtNearest.nearestStation(undefined, 103.85, stations)).toBeNull();
    expect(MrtNearest.nearestStation('abc', 103.85, stations)).toBeNull();
  });

  it('exact station coords → that station, 0m, 1 min walk', () => {
    const n = MrtNearest.nearestStation(1.3506, 103.8489, stations);
    expect(n.name).toBe('Bishan');
    expect(n.distanceM).toBe(0);
    expect(n.walkMin).toBe(1);
  });

  it('uses only the first code of an interchange', () => {
    const n = MrtNearest.nearestStation(1.3506, 103.8489, stations);
    expect(n.code).toBe('NS17');
    expect(n.codes).toEqual(['NS17', 'CC15']);
  });

  it('Bishan HDB block (~450m away) → Bishan, 400–500m band, walk = ceil(m / 80)', () => {
    // 0.004° of latitude ≈ 445m due north of Bishan station
    const n = MrtNearest.nearestStation(1.3546, 103.8489, stations);
    expect(n.name).toBe('Bishan');
    expect(n.distanceM).toBeGreaterThanOrEqual(400);
    expect(n.distanceM).toBeLessThan(500);
    expect(n.walkMin).toBe(Math.ceil(n.distanceM / 80));
    expect(n.walkMin).toBe(6);
  });

  it('Tampines Central → Tampines within 300m', () => {
    const n = MrtNearest.nearestStation(1.3530, 103.9440, stations);
    expect(n.name).toBe('Tampines');
    expect(n.distanceM).toBeLessThan(300);
  });

  it('defaults to the loaded station list', () => {
    const prev = MrtNearest.stations;
    MrtNearest.stations = stations;
    try {
      expect(MrtNearest.nearestStation(1.2836, 103.8517).name).toBe('Raffles Place');
    } finally {
      MrtNearest.stations = prev;
    }
  });
});

describe('MrtNearest.label', () => {
  const stations = JSON.parse(fs.readFileSync(path.join(__dirname, '../../public/data/mrt_stations.json'), 'utf8'));

  it('formats "🚇 <dist> to <name> (<code>) · ~N min walk"', () => {
    const prev = MrtNearest.stations;
    MrtNearest.stations = stations;
    try {
      expect(MrtNearest.label(1.3546, 103.8489)).toBe('🚇 450m to Bishan (NS17) · ~6 min walk');
    } finally {
      MrtNearest.stations = prev;
    }
  });

  it('is empty when coords are unknown or stations are not loaded', () => {
    const prev = MrtNearest.stations;
    MrtNearest.stations = stations;
    try {
      expect(MrtNearest.label(null, null)).toBe('');
    } finally {
      MrtNearest.stations = prev;
    }
    MrtNearest.stations = null;
    try {
      expect(MrtNearest.label(1.3546, 103.8489)).toBe('');
    } finally {
      MrtNearest.stations = prev;
    }
  });

  it('formatDistance switches to km at 1000m', () => {
    expect(MrtNearest.formatDistance(449)).toBe('450m');
    expect(MrtNearest.formatDistance(1234)).toBe('1.2km');
  });
});

describe('App.fetchAcResults — stale response guard', () => {
  it('does not let a slower older query overwrite the dropdown for a newer one', async () => {
    const resolvers = {};
    ctx.API.searchPrivateProjects = (query) => new Promise(res => { resolvers[query] = res; });
    ctx.API.searchStreets = () => Promise.resolve({ streets: [] });
    ctx.API.searchBtoProjects = () => Promise.resolve({ projects: [] });
    App._towns = [];
    App._districts = [];
    const rendered = [];
    const origRender = App.renderAc;
    App.renderAc = function () { rendered.push(this._acItems.map(i => i.value)); };
    try {
      const older = App.fetchAcResults('SKY');
      const newer = App.fetchAcResults('SKYLINE');
      await new Promise(r => setTimeout(r)); // both project requests are in flight
      // Newer resolves first, then the slower older one arrives.
      resolvers['SKYLINE']({ projects: [{ project: 'SKYLINE RESIDENCES', district: '10' }] });
      await newer;
      resolvers['SKY']({ projects: [{ project: 'SKY HABITAT', district: '20' }] });
      await older;
      expect(rendered).toEqual([['SKYLINE RESIDENCES']]);
      expect(App._acItems.map(i => i.value)).toEqual(['SKYLINE RESIDENCES']);
    } finally {
      App.renderAc = origRender;
    }
  });
});

// ─── BTO exact-slug routing (/bto/<slug> deep links + autocomplete picks) ──
describe('BTO slug routing', () => {
  const PATCHED = ['track', 'search', '_showBtoProject', 'hideAc'];
  let saved, calls;

  beforeEach(() => {
    saved = { app: Object.fromEntries(PATCHED.map(k => [k, App[k]])), api: ctx.API.getBtoProjectOverviewBySlug, path: ctx.location.pathname, items: App._acItems };
    calls = { track: [], search: 0, shown: [], slugs: [] };
    App.track = (name, params) => calls.track.push({ name, params });
    App.search = async () => { calls.search++; App.track('search', { search_type: 'town' }); };
    App._showBtoProject = (data) => calls.shown.push(data);
    App.hideAc = () => {};
  });

  afterEach(() => {
    Object.assign(App, saved.app);
    ctx.API.getBtoProjectOverviewBySlug = saved.api;
    ctx.location.pathname = saved.path;
    App._acItems = saved.items;
  });

  const hit = { project: 'JADE SPRING @ YISHUN (PHASE 2)', display_name: 'Jade Spring @ Yishun (Phase 2)', town: 'YISHUN' };
  const stubLookup = (result) => {
    ctx.API.getBtoProjectOverviewBySlug = async (slug) => { calls.slugs.push(slug); if (result instanceof Error) throw result; return result; };
  };
  const btoItem = { type: 'bto', label: hit.display_name, value: hit.display_name, slug: 'jade-spring-yishun-phase-2' };
  const searchEvents = () => calls.track.filter(t => t.name === 'search');

  it('/bto/<slug> opens the exact project without calling search()', async () => {
    stubLookup(hit);
    ctx.location.pathname = '/bto/jade-spring-yishun-phase-2';
    await App.handleUrlRoute();
    expect(calls.slugs).toEqual(['jade-spring-yishun-phase-2']);
    expect(calls.shown).toEqual([hit]);
    expect(calls.search).toBe(0);
  });

  it('/bto/<slug> falls back to search() when the slug is not found', async () => {
    stubLookup(null);
    ctx.location.pathname = '/bto/no-such-bto';
    await App.handleUrlRoute();
    expect(calls.shown).toHaveLength(0);
    expect(calls.search).toBe(1);
  });

  it('/bto/<slug> falls back to search() when the lookup throws', async () => {
    stubLookup(new Error('network'));
    ctx.location.pathname = '/bto/jade-spring-yishun-phase-2';
    const origErr = console.error; console.error = () => {};
    try { await App.handleUrlRoute(); } finally { console.error = origErr; }
    expect(calls.search).toBe(1);
  });

  it('autocomplete BTO pick opens by slug and tracks exactly one search event', async () => {
    stubLookup(hit);
    App._acItems = [btoItem];
    await App.selectAc(0);
    expect(calls.slugs).toEqual(['jade-spring-yishun-phase-2']);
    expect(calls.shown).toEqual([hit]);
    expect(calls.search).toBe(0);
    expect(searchEvents()).toHaveLength(1);
    expect(searchEvents()[0].params.search_type).toBe('bto');
  });

  it('autocomplete BTO pick that misses falls back to search() with no double-counted search event', async () => {
    stubLookup(null);
    App._acItems = [btoItem];
    await App.selectAc(0);
    expect(calls.search).toBe(1);
    expect(searchEvents()).toHaveLength(1);
  });

  it('non-BTO autocomplete pick skips the slug lookup', async () => {
    stubLookup(hit);
    App._acItems = [{ type: 'town', label: 'Yishun', value: 'YISHUN' }];
    await App.selectAc(0);
    expect(calls.slugs).toHaveLength(0);
    expect(calls.search).toBe(1);
  });
});

describe('room button groups', () => {
  const reset = () => App.selectedFlatTypes.clear();
  afterEach(reset);

  it('expands selected groups to real flat types for the API', () => {
    expect(App._getFlatTypeParam()).toBe('ALL');
    App.selectedFlatTypes.add('2 ROOM');
    App.selectedFlatTypes.add('5 ROOM');
    expect(App._getFlatTypeParam()).toBe('1 ROOM,2 ROOM,5 ROOM,EXECUTIVE,MULTI-GENERATION');
  });

  it('labels the top group 5 Room+', () => {
    expect(App.roomLabel('5 ROOM')).toBe('5 Room+');
    expect(App.roomLabel('4 ROOM')).toBe('4 Room');
  });

  it('groups HDB flat types', () => {
    expect(App.roomGroupOfHdb('1 ROOM')).toBe('2 ROOM');
    expect(App.roomGroupOfHdb('EXECUTIVE')).toBe('5 ROOM');
    expect(App.roomGroupOfHdb('MULTI-GENERATION')).toBe('5 ROOM');
    expect(App.roomGroupOfHdb('CONDOMINIUM')).toBeNull();
  });

  it('groups private units by floor area; landed is always 5 ROOM+', () => {
    expect(App.roomGroupOfPrivate(64.9, 'CONDOMINIUM')).toBe('2 ROOM');
    expect(App.roomGroupOfPrivate(65, 'APARTMENT')).toBe('3 ROOM');
    expect(App.roomGroupOfPrivate(85, 'APARTMENT')).toBe('4 ROOM');
    expect(App.roomGroupOfPrivate(110, 'CONDOMINIUM')).toBe('5 ROOM');
    expect(App.roomGroupOfPrivate(40, 'TERRACE')).toBe('5 ROOM');
    expect(App.roomGroupOfPrivate(null, 'CONDOMINIUM')).toBeNull();
  });

  it('sorts BTO flats: Flexi by resale type, Studio as 2 RM, 3Gen as 5 RM+, unsplit rows under both', () => {
    expect(App.roomGroupsOfBto({ bto_label: '2-Room Flexi (Type 1)', resale_flat_type: '2 ROOM' })).toEqual(['2 ROOM']);
    expect(App.roomGroupsOfBto({ bto_label: 'Studio Apartment (Type 1)', resale_flat_type: null })).toEqual(['2 ROOM']);
    expect(App.roomGroupsOfBto({ bto_label: '3Gen', resale_flat_type: 'MULTI-GENERATION' })).toEqual(['5 ROOM']);
    expect(App.roomGroupsOfBto({ bto_label: '4-Room / 5-Room (split unrecoverable)', resale_flat_type: null })).toEqual(['4 ROOM', '5 ROOM']);
  });

  it('roomFilterAllows lets everything through when nothing is selected', () => {
    expect(App.roomFilterAllows(null)).toBe(true);
    App.selectedFlatTypes.add('3 ROOM');
    expect(App.roomFilterAllows('3 ROOM')).toBe(true);
    expect(App.roomFilterAllows('4 ROOM')).toBe(false);
    expect(App.roomFilterAllows(null)).toBe(false);
  });
});

// ─── MRT station search ───────────────────────────────────────────────────
describe('MRT station search', () => {
  const all = JSON.parse(fs.readFileSync(path.join(__dirname, '../../public/data/mrt_stations.json'), 'utf8'));
  let saved;
  beforeEach(() => {
    saved = { stations: MrtNearest.stations, towns: App._towns, districts: App._districts, render: App.renderAc, show: App._showMrtStation, api: { ...ctx.API } };
    MrtNearest.stations = all;
    App._towns = ['BISHAN', 'TAMPINES'];
    App._districts = [];
    App.renderAc = () => {};
    ctx.API.searchPrivateProjects = () => Promise.resolve({ projects: [] });
    ctx.API.searchBtoProjects = () => Promise.resolve({ projects: [] });
    ctx.API.searchStreets = () => Promise.resolve({ streets: [] });
  });
  afterEach(() => {
    MrtNearest.stations = saved.stations;
    App._towns = saved.towns;
    App._districts = saved.districts;
    App.renderAc = saved.render;
    App._showMrtStation = saved.show;
    Object.assign(ctx.API, saved.api);
  });

  it('data: every station has a code per line, and no code is used twice', () => {
    const codes = all.flatMap(s => s.codes);
    expect(all.every(s => s.codes.length === s.lines.length && s.codes.every((c, i) => c.startsWith(s.lines[i])))).toBe(true);
    expect(codes.filter((c, i) => codes.indexOf(c) !== i)).toEqual([]);
  });

  it('lists each MRT station once and leaves out LRT-only stops', () => {
    const names = MrtNearest.mrtStations().map(s => s.name);
    expect(names.filter(n => n === 'Woodlands')).toHaveLength(1);
    expect(names).toContain('Bukit Panjang');
    expect(names).not.toContain('Fajar');
  });

  it('data: the only missing codes are stations that never opened', () => {
    const have = new Set(all.flatMap(s => s.codes));
    const missing = Object.entries({ NS: 28, EW: 33, NE: 18, CC: 34, DT: 37, TE: 31 })
      .flatMap(([l, n]) => Array.from({ length: n }, (_, i) => `${l}${i + 1}`)).filter(c => !have.has(c));
    expect(missing).toEqual(['NS6', 'NE2', 'CC18', 'TE10', 'TE21']);
  });

  it('picks the layout from HDB sales, not from the room filter', async () => {
    const calls = [];
    const saveFns = { r: App.renderResults, d: App.renderDistrictResults, p: App.renderPrivateSummary };
    App.renderResults = () => calls.push('hdb');
    App.renderDistrictResults = () => calls.push('private-layout');
    App.renderPrivateSummary = () => calls.push('private-panel');
    const run = async (popular, found) => {
      calls.length = 0;
      ctx.API.getStationOverview = async () => ({ hdb: { town_summary: { most_popular_type: popular, total_transactions_12m: 0 } }, priv: { found } });
      await App._showMrtStation(all[0], request => request);
      return [...calls];
    };
    try {
      expect(await run('4 ROOM', true)).toEqual(['hdb', 'private-panel']); // filter matched nothing
      expect(await run(null, true)).toEqual(['private-layout']);
      expect(await run(null, false)).toEqual(['hdb']);
    } finally {
      Object.assign(App, { renderResults: saveFns.r, renderDistrictResults: saveFns.d, renderPrivateSummary: saveFns.p, lastResolvedData: null });
    }
  });

  it('/mrt/<slug> searches the station; an unknown slug only alerts', async () => {
    const input = { value: '', classList: { add() {}, remove() {}, contains: () => false } };
    const alerts = [];
    const saveFns = { search: App.search, showAlert: App.showAlert };
    const origGet = ctx.document.getElementById;
    const searched = [];
    ctx.document.getElementById = () => input;
    App.search = async () => { searched.push(input.value); };
    App.showAlert = m => alerts.push(m);
    try {
      ctx.location.pathname = '/mrt/one-north';
      await App.handleUrlRoute();
      ctx.location.pathname = '/mrt/nowhere';
      await App.handleUrlRoute();
    } finally {
      ctx.location.pathname = '/';
      ctx.document.getElementById = origGet;
      Object.assign(App, saveFns);
    }
    expect(searched).toEqual(['one-north MRT']);
    expect(alerts).toHaveLength(1);
  });

  it('MRT lines default to on for station pages only, until the user chooses', async () => {
    const O = ctx.MrtOverlay;
    const saveAdd = O.addTo;
    O.addTo = () => {};
    const shown = (byDefault) => { O.restoreIfNeeded({}, byDefault); return O.visible; };
    try {
      expect([shown(true), shown(false)]).toEqual([true, false]);
      shown(true);
      await O.toggle({}); // hides
      expect(shown(true)).toBe(false);
      await O.toggle({}); // shows
      expect(shown(false)).toBe(true);
    } finally {
      Object.assign(O, { addTo: saveAdd, userChoice: null, visible: false, stations: null });
    }
  });

  it('hides a station until its opening date', async () => {
    const day = 86400000;
    const iso = t => new Date(t).toISOString().slice(0, 10);
    MrtNearest.stations = null;
    MrtNearest._loading = null;
    ctx.fetch = () => Promise.resolve({ json: () => Promise.resolve([
      { name: 'Open', opens: iso(Date.now() - day) }, { name: 'Future', opens: iso(Date.now() + 2 * day) }, { name: 'Old' },
    ]) });
    try {
      expect((await MrtNearest.load()).map(s => s.name)).toEqual(['Open', 'Old']);
    } finally {
      delete ctx.fetch;
      MrtNearest._loading = null;
    }
  });

  it('typing "tampines" suggests the town, then its MRT stations', async () => {
    await App.fetchAcResults('tampines');
    expect(App._acItems.map(i => i.value)).toEqual(['TAMPINES', 'Tampines MRT', 'Tampines East MRT', 'Tampines West MRT']);
  });

  it('"bishan mrt" opens the station; "Bishan" and codes do not', async () => {
    const opened = [];
    const resolved = [];
    App._showMrtStation = async (s) => { opened.push(s.name); };
    ctx.API.resolve = async (q) => { resolved.push(q); return { resolved: false, message: 'x' }; };
    const input = { value: '', disabled: false, classList: { add() {}, remove() {} } };
    const origGet = ctx.document.getElementById;
    const origAlert = App.showAlert;
    ctx.document.getElementById = () => input;
    App.showAlert = () => {};
    try {
      for (const q of ['bishan mrt', 'Bishan', 'NS17', 'Atlantis MRT']) { input.value = q; await App.search(); }
    } finally {
      ctx.document.getElementById = origGet;
      App.showAlert = origAlert;
    }
    expect(opened).toEqual(['Bishan']);
    expect(resolved).toEqual(['Bishan', 'NS17', 'Atlantis MRT']);
  });
});

// ─── Street search ────────────────────────────────────────────────────────
describe('street search', () => {
  const input = { value: '', disabled: false, classList: { add() {}, remove() {}, contains: () => false } };
  let saved, opened, projects;
  beforeEach(() => {
    saved = {
      app: Object.fromEntries(['_towns', '_districts', '_acItems', 'renderAc', 'hideAc', 'showAlert', '_showStreet', '_showPrivateProject', 'renderResults', 'renderDistrictResults', 'renderPrivateSummary', '_mergePrivateSales', 'lastResolvedData'].map(k => [k, App[k]])),
      api: { ...ctx.API }, get: ctx.document.getElementById, stations: MrtNearest.stations,
    };
    opened = [];
    projects = [];
    MrtNearest.stations = [];
    App._towns = [];
    App._districts = [];
    App.renderAc = App.hideAc = App.showAlert = () => {};
    App._showStreet = async s => { opened.push(`street:${s}`); return true; };
    App._showPrivateProject = d => opened.push(`project:${d.name}`);
    ctx.document.getElementById = () => input;
    ctx.API.resolve = async () => ({ resolved: false });
    ctx.API.searchPrivateProjects = async () => ({ projects });
    ctx.API.getPrivateProjectOverview = async name => ({ found: true, name });
    ctx.API.searchBtoProjects = async () => ({ projects: [] });
    ctx.API.searchStreets = async q => ({ streets: [{ name: 'Pine Grove', slug: 'pine-grove', exact: /^pine grove$/i.test(q) }] });
  });
  afterEach(() => {
    Object.assign(App, saved.app);
    Object.assign(ctx.API, saved.api);
    ctx.document.getElementById = saved.get;
    MrtNearest.stations = saved.stations;
  });
  const typed = async value => { opened.length = 0; input.value = value; await App.search(); return [...opened]; };

  it('Enter: same-named condo first, then the exact street, then a partly matching condo', async () => {
    projects = [{ project: 'PINE GROVE' }];
    expect(await typed('Pine Grove')).toEqual(['project:PINE GROVE']);
    projects = [{ project: 'PINE GROVE PARK' }];
    expect(await typed('Pine Grove')).toEqual(['street:pine-grove']);
    projects = [];
    expect(await typed('Pine Grove')).toEqual(['street:pine-grove']);
    expect(await typed('Pine')).toEqual([]);
  });

  it('a failed street lookup does not break the project search', async () => {
    projects = [{ project: 'PINE GROVE PARK' }];
    ctx.API.searchStreets = async () => { throw new Error('down'); };
    expect(await typed('Pine Grove')).toEqual(['project:PINE GROVE PARK']);
  });

  it('the suggestion opens the street even when a condo has the same name', async () => {
    projects = [{ project: 'PINE GROVE', district: '21' }];
    await App.fetchAcResults('pine grove');
    expect(App._acItems.map(i => i.type)).toEqual(['project', 'street']);
    await App.selectAc(1);
    expect(opened).toEqual(['street:pine-grove']);
  });

  it('/street/<slug> opens the street', async () => {
    try {
      ctx.location.pathname = '/street/pine-grove';
      await App.handleUrlRoute();
    } finally { ctx.location.pathname = '/'; }
    expect(opened).toEqual(['street:pine-grove']);
  });

  it('lists older sales whichever layout the page uses', () => {
    const calls = [];
    App.lastResolvedData = { isStreet: true };
    App.renderResults = d => calls.push(['hdb', d.has_private_sales]);
    App.renderDistrictResults = d => calls.push(['private', d.recent_transactions.length]);
    App.renderPrivateSummary = () => calls.push(['panel']);
    App._mergePrivateSales = d => calls.push(['merge', d.recent_transactions.length]);
    const run = (popular, found) => {
      calls.length = 0;
      App._renderArea({ town_summary: { most_popular_type: popular }, recent_transactions: [1, 2] }, { found, recent_transactions: [3] });
      return [...calls];
    };
    expect(run('4 ROOM', true)).toEqual([['hdb', true], ['panel']]);
    expect(run(null, true)).toEqual([['private', 3]]);
    expect(run(null, false)).toEqual([['hdb', true], ['merge', 1]]);
  });
});

// ─── Condo / Apartment as one type ────────────────────────────────────────
describe('Condo / Apartment label', () => {
  const cards = items => { const el = {}; App._renderPrivateTypeCards(el, items); return el.innerHTML; };
  const item = o => ({ property_type: 'CONDO / APARTMENT', size_group: '4 ROOM', count: 3, avg_price: 1e6, avg_psm: 20000, avg_area: 95, new_avg_psm: 30000, resale_avg_psm: 15000, ...o });

  it('merges only Condominium and Apartment', () => {
    expect(['CONDOMINIUM', 'APARTMENT', 'EXECUTIVE CONDOMINIUM', 'TERRACE', '4 ROOM'].map(t => App.displayType(t)))
      .toEqual(['Condo / Apartment', 'Condo / Apartment', 'Executive Condo (EC)', 'TERRACE', '4 ROOM']);
  });

  it('shows new and resale $/sqft only on a combined card that has both', () => {
    expect(cards([item()])).toMatch(/New \$2,787\/sqft<br>Resale \$1,394\/sqft/);
    expect(cards([item({ new_avg_psm: null })])).not.toContain('Resale $');
    expect(cards([item({ property_type: 'EXECUTIVE CONDOMINIUM' })])).not.toContain('Resale $');
  });

  it('one filter option covers both labels; the search box still finds URA\'s own label', () => {
    const els = Object.fromEntries(['tx-search', 'tx-filter-type', 'tx-filter-storey', 'tx-filter-lease', 'tx-sort'].map(id => [id, { value: '' }]));
    const options = [{ value: '' }];
    Object.assign(els['tx-filter-type'], { options, remove: i => options.splice(i, 1), appendChild: o => options.push(o) });
    const saved = { get: ctx.document.getElementById, create: ctx.document.createElement, txs: App.allTransactions, render: App.renderTransactionsTable, size: new Set(App.selectedFlatTypes) };
    let shown;
    ctx.document.getElementById = id => els[id] || { textContent: '' };
    ctx.document.createElement = () => ({});
    App.renderTransactionsTable = rows => { shown = rows.map(r => r.flat_type); };
    App.selectedFlatTypes.clear();
    App.allTransactions = ['CONDOMINIUM', 'APARTMENT', 'EXECUTIVE CONDOMINIUM', 'TERRACE'].map(flat_type => ({ flat_type, month: '2025-01', resale_price: 1 }));
    try {
      App.populateTypeFilter(App.allTransactions);
      expect(options.slice(1).map(o => o.value)).toEqual(['Condo / Apartment', 'Executive Condo (EC)', 'TERRACE']);
      els['tx-filter-type'].value = 'Condo / Apartment';
      App.applyTransactionFilters();
      expect(shown).toEqual(['CONDOMINIUM', 'APARTMENT']);
      els['tx-filter-type'].value = '';
      els['tx-search'].value = 'condominium';
      App.applyTransactionFilters();
      expect(shown).toEqual(['CONDOMINIUM', 'EXECUTIVE CONDOMINIUM']);
    } finally {
      ctx.document.getElementById = saved.get; ctx.document.createElement = saved.create;
      Object.assign(App, { allTransactions: saved.txs, renderTransactionsTable: saved.render });
      saved.size.forEach(g => App.selectedFlatTypes.add(g));
    }
  });
});

// ─── Postal codes that aren't HDB blocks ──────────────────────────────────
describe('address search', () => {
  const place = { resolved: false, type: 'address', input: '018956', address: '10 Bayfront Avenue', building: 'Sands Expo', project: null, lat: 1.28, lng: 103.86 };
  const run = async (resolved, found = true) => {
    const out = {};
    const saved = { app: Object.fromEntries(['_renderArea', '_showPrivateProject', 'showAlert', 'lastResolvedData', 'currentPostalCode'].map(k => [k, App[k]])), api: { ...ctx.API }, get: ctx.document.getElementById };
    ctx.document.getElementById = () => ({ value: '018956', classList: { add() {}, remove() {} } });
    Object.assign(ctx.API, {
      resolve: async () => resolved,
      getStationOverview: async (lat, lng) => { out.at = [lat, lng]; return { hdb: {}, priv: {} }; },
      getPrivateProjectOverview: async name => ({ found, name }),
    });
    App._renderArea = () => { out.area = App._searchedArea(); out.postal = App.currentPostalCode; };
    App._showPrivateProject = (d, suffix) => { out.project = d.name + suffix; };
    App.showAlert = m => { out.alert = m; };
    try { await App.search(); } finally {
      Object.assign(App, saved.app); Object.assign(ctx.API, saved.api); ctx.document.getElementById = saved.get;
    }
    return out;
  };

  it('shows sales within 800m of the building, at /postal/<code>', async () => {
    const out = await run(place);
    expect(out.at).toEqual([1.28, 103.86]);
    expect(out.area).toMatchObject({ type: 'postal', postal: '018956', projectName: 'Sands Expo (10 Bayfront Avenue)' });
    expect(out.postal).toBe('018956');
  });

  it("opens the condo's own page, or nearby sales when it has none", async () => {
    expect((await run({ ...place, project: 'SKY HABITAT' })).project).toBe('SKY HABITAT (10 Bayfront Avenue, S018956)');
    expect((await run({ ...place, project: 'SKY HABITAT' }, false)).at).toEqual([1.28, 103.86]);
  });

  it('passes on why a code could not be opened', async () => {
    expect((await run({ resolved: false, unavailable: true, message: 'temporarily unavailable' })).alert).toBe('temporarily unavailable');
  });
});
