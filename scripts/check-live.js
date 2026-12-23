#!/usr/bin/env node
/**
 * After a frontend deploy: are the live JS/CSS files the ones we just deployed? A request during the
 * rollout can make Cloudflare keep an OLD file under the new ?v=N for a year (v=41, Dec 2026).
 * Run via: npm run deploy / deploy:frontend (called automatically), or on its own: npm run check:live.
 * Exits 1 when a live file differs. It sees only the Cloudflare location nearest to you.
 */
const fs = require('fs');
const path = require('path');

const SITE = 'https://worthit.canlah.app';
const PUBLIC = path.join(__dirname, '..', 'public');

/** "/js/app.js?v=45" for every versioned file index.html loads */
const versionedFiles = html => [...html.matchAll(/(?:src|href)="(\/[^"?]+\?v=\d+)"/g)].map(m => m[1]);

/**
 * Waits until the site serves the new files, then checks the real ?v=N addresses. Until then it only asks
 * for throwaway addresses (?rollout=…): asking for ?v=N too early is what caches an old file.
 * Returns the addresses that differ; throws if the rollout never finishes.
 */
async function checkLive({ html, readLocal, get, sleep, tries = 36, delayMs = 5000, settled = 3 }) {
  const files = versionedFiles(html);
  if (!files.length) throw new Error('no versioned files found in index.html');
  const version = files[0].split('?')[1];
  const same = async url => (await get(url)) === readLocal(url.split('?')[0]);

  // Several good rounds in a row: servers switch over one by one
  for (let round = 1, good = 0; good < settled; round++) {
    if (round > tries) throw new Error(`the site is still not serving ${version}`);
    if (round > 1) await sleep(delayMs);
    const fresh = `rollout=${Date.now()}-${round}`;
    const results = await Promise.all([
      get(`/?${fresh}`).then(page => page.includes(`?${version}"`)),
      ...files.map(f => same(`${f.split('?')[0]}?${fresh}`)),
    ].map(p => p.catch(() => false)));
    good = results.every(Boolean) ? good + 1 : 0;
  }

  const ok = await Promise.all(files.map(f => same(f)));
  return files.filter((_, i) => !ok[i]);
}

async function main() {
  const stale = await checkLive({
    html: fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8'),
    readLocal: file => fs.readFileSync(path.join(PUBLIC, file), 'utf8'),
    get: async url => {
      const resp = await fetch(SITE + url, { headers: { 'User-Agent': 'deploy-check' }, signal: AbortSignal.timeout(15000) });
      if (!resp.ok) throw new Error(`${url}: HTTP ${resp.status}`);
      return resp.text();
    },
    sleep: ms => new Promise(r => setTimeout(r, ms)),
  });
  if (stale.length) throw new Error(`old files are being served:\n  ${stale.join('\n  ')}\nRun "npm run deploy:frontend" again: it gives every file a new address.`);
  console.log('check-live: every live JS/CSS file matches this deploy');
}

if (require.main === module) main().catch(err => { console.error(`❌ check-live: ${err.message}`); process.exit(1); });

module.exports = { checkLive, versionedFiles };
