'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Runs scripts/deploy-frontend.js with a fake `npx`, so nothing is ever deployed
describe.skipIf(process.platform === 'win32')('scripts/deploy-frontend.js exit code', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-npx-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const deployWith = body => {
    fs.writeFileSync(path.join(dir, 'npx'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const script = path.join(__dirname, '../../scripts/deploy-frontend.js');
    // Only the fake npx and the shell are on PATH
    return spawnSync(process.execPath, [script], { cwd: dir, env: { PATH: `${dir}:/bin:/usr/bin` } }).status;
  };

  it('is 0 when wrangler succeeds', () => expect(deployWith('exit 0')).toBe(0));
  it('is wrangler\'s own code when it fails', () => expect(deployWith('exit 3')).toBe(3));
  it('is not 0 when wrangler is killed', () => {
    expect(deployWith('kill -9 $$')).not.toBe(0);
    expect(deployWith('kill -9 $PPID')).not.toBe(0); // the shell that runs it, too
  });
});
