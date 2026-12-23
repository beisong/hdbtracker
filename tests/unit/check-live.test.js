'use strict';
const { checkLive } = require('../../scripts/check-live.js');

const html = '<link href="/css/a.css?v=7"><script src="/js/b.js?v=7"></script><script src="https://cdn.example/x.js?v=1"></script>';
const readLocal = file => `new ${file}`;

/** Fake site: the rollout finishes at round `doneAt`; `cached` holds old copies of ?v=7 addresses */
function site({ doneAt = 1, cached = [] } = {}) {
  let round = 1;
  const asked = [];
  return {
    asked,
    sleep: async () => { round++; },
    get: async url => {
      asked.push({ url, round });
      const [file, query] = url.split('?');
      if (cached.includes(url)) return 'old';
      if (round < doneAt) return 'old';
      return file === '/' ? html : `new ${file}`;
    },
  };
}
const check = (s, opts) => checkLive({ html, readLocal, get: s.get, sleep: s.sleep, ...opts });

describe('checkLive', () => {
  it('passes when every live file matches', async () => {
    expect(await check(site())).toEqual([]);
  });

  it('never asks for the real ?v=N addresses before the rollout has settled', async () => {
    const s = site({ doneAt: 4 });
    expect(await check(s)).toEqual([]);
    const real = s.asked.filter(a => a.url.includes('?v=7'));
    expect(real.map(a => a.url).sort()).toEqual(['/css/a.css?v=7', '/js/b.js?v=7']);
    expect(Math.min(...real.map(a => a.round))).toBe(6); // good rounds 4, 5 and 6 come first
  });

  it('names an old file cached under the new address', async () => {
    expect(await check(site({ cached: ['/js/b.js?v=7'] }))).toEqual(['/js/b.js?v=7']);
  });

  it('gives up when the new version never arrives', async () => {
    const s = site({ doneAt: 999 });
    await expect(check(s, { tries: 5 })).rejects.toThrow('still not serving v=7');
    expect(s.asked.some(a => a.url.includes('?v=7'))).toBe(false);
  });
});
