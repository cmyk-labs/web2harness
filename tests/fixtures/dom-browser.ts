import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright-core';

export const domChromium = {
  launch(options: { executablePath?: string; headless: true }) {
    assert.ok(options.executablePath, 'CHATGPT_DOM_TEST_BROWSER must name the fixture browser');
    return launchDomBrowser(options.executablePath);
  },
};

/** Fresh fixture only: no application profile, credentials, or installed app. */
export async function launchDomBrowser(executablePath: string): Promise<Browser> {
  const parent = realpathSync(tmpdir());
  const profile = mkdtempSync(join(parent, 'web2harness-dom-cdp-'));
  const child = spawn('node', [fileURLToPath(new URL('./dom-browser-host.mjs', import.meta.url)), profile, executablePath], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-16_384); });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('exit', code => resolve(code));
    child.once('error', reject);
  });
  // The exit promise is also consumed during teardown, including startup errors.
  void exited.catch(() => {});
  child.stdin.on('error', error => { stderr = (stderr + String(error)).slice(-16_384); });
  let closing: Promise<void> | undefined;
  function closeHost(): Promise<void> {
    return closing ??= (async () => {
      child.stdin.end();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const code = await Promise.race([exited, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Owned DOM browser host did not exit; fixture profile preserved')), 10_000);
        })]);
        assert.equal(code, 0, stderr || 'Owned DOM browser host failed');
        assert.equal(realpathSync(profile), profile);
        assert.equal(dirname(profile), parent);
        assert.equal(lstatSync(profile).isSymbolicLink(), false);
        rmSync(profile, { recursive: true, force: true });
      } finally { clearTimeout(timer); }
    })();
  }
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      let text = '';
      const timer = setTimeout(() => { cleanup(); reject(new Error('Owned DOM browser startup timed out')); }, 12_000);
      function cleanup() { clearTimeout(timer); child.stdout.off('data', onData); }
      function onData(chunk: Buffer) {
        text += chunk.toString();
        if (text.length > 4096) { cleanup(); reject(new Error('Unexpected DOM browser startup output')); return; }
        if (!text.includes('\n')) return;
        cleanup();
        try {
          const value = JSON.parse(text.slice(0, text.indexOf('\n'))).endpoint;
          assert.match(value, /^http:\/\/127\.0\.0\.1:\d+$/);
          resolve(value);
        } catch (error) { reject(error); }
      }
      child.stdout.on('data', onData);
      void exited.then(() => { cleanup(); reject(new Error(stderr || 'DOM browser exited before readiness')); }, error => { cleanup(); reject(error); });
    });
    const browser = await chromium.connectOverCDP(endpoint, { timeout: 10_000 });
    const disconnect = browser.close.bind(browser);
    browser.close = async options => { try { await disconnect(options); } finally { await closeHost(); } };
    return browser;
  } catch (error) {
    try { await closeHost(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'DOM browser startup and teardown failed'); }
    throw error;
  }
}
