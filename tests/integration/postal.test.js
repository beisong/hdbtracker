'use strict';
const request = require('../helpers/createApp.js');
const { _test: { reset, nice } } = require('../../server/postal.js');

const row = (POSTAL, BUILDING, BLK_NO, ROAD_NAME, LATITUDE = '1.2824', LONGITUDE = '103.8590') => ({ POSTAL, BUILDING, BLK_NO, ROAD_NAME, LATITUDE, LONGITUDE });
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
const token = (value = 't1', secs = 259200) => reply(200, { access_token: value, expiry_timestamp: String(Math.floor(Date.now() / 1000) + secs) });

let calls;
/** Fake OneMap: search(authHeader) → reply; login() → reply */
function oneMap({ login = () => token(), search }) {
  calls = { login: 0, search: 0 };
  global.fetch = async (url, opts) => {
    if (String(url).includes('getToken')) { calls.login++; return login(calls.login); }
    calls.search++;
    return search(opts.headers.Authorization);
  };
}
const resolve = async q => (await request.get(`/api/resolve?q=${q}`)).body;

describe('postal codes that are not HDB blocks', () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    reset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.ONEMAP_EMAIL = 'test@example.com';
    process.env.ONEMAP_EMAIL_PASSWORD = 'test';
  });
  afterEach(() => {
    global.fetch = realFetch;
    process.env.ONEMAP_EMAIL = process.env.ONEMAP_EMAIL_PASSWORD = '';
    vi.restoreAllMocks();
  });

  it('resolves to a building and position, never to an HDB town', async () => {
    oneMap({ search: () => reply(200, { results: [row('018956', 'SANDS EXPO AND CONVENTION CENTRE', '10', 'BAYFRONT AVENUE')] }) });
    const body = await resolve('018956');
    expect(body).toEqual({
      resolved: false, message: expect.stringContaining('refresh the page'), // what a page from before this feature shows
      type: 'address', input: '018956', address: '10 Bayfront Avenue',
      building: 'Sands Expo and Convention Centre', project: null, lat: 1.2824, lng: 103.859,
    });
    await resolve('018956');
    expect(calls).toEqual({ login: 1, search: 1 }); // one login, and the second lookup is cached
  });

  it('several tenants at one code: uses the saved building name, not the first tenant', async () => {
    oneMap({ search: () => reply(200, { results: [row('569933', 'ABUNDANT LIFE FAMILY CHURCH', '53', 'ANG MO KIO AVENUE 3'), row('569933', 'AMK HUB', '53', 'ANG MO KIO AVENUE 3')] }) });
    expect((await resolve('569933')).building).toBe('Ang Mo Kio Hub');
    oneMap({ search: () => reply(200, { results: [row('111111', 'SHOP A', '1', 'SOME ROAD'), row('111111', 'SHOP B', '1', 'SOME ROAD')] }) });
    expect(await resolve('111111')).toMatchObject({ building: null, address: '1 Some Road' });
  });

  it('names the condo at that address, but not one of the same name elsewhere', async () => {
    oneMap({ search: () => reply(200, { results: [row('570001', 'SKY HABITAT', '7', 'BISHAN STREET 15', '1.3521', '103.8198')] }) });
    expect((await resolve('570001')).project).toBe('SKY HABITAT');
    oneMap({ search: () => reply(200, { results: [row('570002', 'SKY HABITAT', '7', 'FAR ROAD', '1.3000', '103.9500')] }) });
    expect((await resolve('570002')).project).toBeNull();
  });

  it('says a made-up code is not real', async () => {
    oneMap({ search: () => reply(200, { results: [] }) });
    const body = await resolve('999999');
    expect(body.resolved).toBe(false);
    expect(body.unavailable).toBeUndefined();
    expect(body.message).toContain('not a Singapore postal code');
  });

  it('ignores results for another code', async () => {
    oneMap({ search: () => reply(200, { results: [row('123456', 'ELSEWHERE', '1', 'OTHER ROAD')] }) });
    expect((await resolve('999998')).type).toBeUndefined();
  });

  it('logs in again when the token is refused', async () => {
    oneMap({
      login: n => token(`t${n}`),
      search: auth => (auth === 't1' ? reply(401, {}) : reply(200, { results: [row('018956', 'NIL', '10', 'BAYFRONT AVENUE')] })),
    });
    expect(await resolve('018956')).toMatchObject({ type: 'address', building: null, address: '10 Bayfront Avenue' });
    expect(calls).toEqual({ login: 2, search: 2 });
  });

  it('OneMap down: uses the saved list, and otherwise says so instead of "not found"', async () => {
    const down = [
      { search: () => reply(500, {}) },
      { search: () => reply(429, {}) },
      { search: () => { throw new Error('timeout'); } },
      { search: () => reply(401, {}) },
      { login: () => reply(401, {}), search: () => reply(200, { results: [] }) },
    ];
    for (const fake of down) {
      reset();
      oneMap(fake);
      expect(await resolve('569933')).toMatchObject({ type: 'address', building: 'Ang Mo Kio Hub', lat: 1.36944 });
      expect(await resolve('999997')).toMatchObject({ resolved: false, unavailable: true });
      expect(calls.search).toBeLessThanOrEqual(4);
    }
    expect(calls.login).toBe(1); // a refused login isn't repeated for every search
  });

  it('works from the saved list with no login configured, without calling OneMap', async () => {
    process.env.ONEMAP_EMAIL = '';
    oneMap({ search: () => reply(200, { results: [] }) });
    expect((await resolve('018956')).address).toBe('10 Bayfront Avenue');
    expect(calls).toEqual({ login: 0, search: 0 });
  });

  it('/postal/<non-HDB code> has its own title and is noindex', async () => {
    const meta = (await request.get('/api/seo/metadata?route=/postal/018956')).body;
    expect(meta.title).toContain('018956');
    expect(meta.canonical).toMatch(/\/postal\/018956$/);
    expect(meta.robots).toBe('noindex, follow');
    expect((await request.get('/api/seo/metadata?route=/postal/460100')).body.robots).not.toBe('noindex, follow');
  });

  it('nice() keeps names readable', () => {
    expect(nice("NATIONAL UNIVERSITY OF SINGAPORE (PRINCE GEORGE'S PARK)")).toBe("National University of Singapore (Prince George's Park)");
  });
});
