import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';

// Node owns the fresh Chromium process; Bun exercises the application over CDP,
// as it does against the Node/Electron-owned browser in the desktop application.
const [profile, executablePath] = process.argv.slice(2);
assert.ok(profile && executablePath);
assert.equal(fs.realpathSync(profile), profile);
assert.equal(fs.lstatSync(profile).isSymbolicLink(), false);
let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    executablePath, headless: true, timeout: 10_000,
    args: ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'],
  });
  const [port, browserPath] = fs.readFileSync(`${profile}/DevToolsActivePort`, 'utf8').trim().split(/\r?\n/);
  assert.match(port, /^\d+$/);
  assert.match(browserPath, /^\/devtools\/browser\/[a-f0-9-]+$/);
  process.stdout.write(JSON.stringify({ endpoint: `http://127.0.0.1:${port}` }) + '\n');
  await new Promise(resolve => {
    process.stdin.once('data', resolve);
    process.stdin.once('end', resolve);
    process.stdin.resume();
  });
} finally {
  await context?.close();
  process.stdin.pause();
}
