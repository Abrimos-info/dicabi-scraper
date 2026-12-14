#!/usr/bin/env node
/**
 * Keeps one Chrome open for several batch.js runs (--browser-url), each with its own context and
 * proxy. Runs under xvfb-run (deploy/dicabi-chrome.service). Listens on 127.0.0.1 only.
 *   node scripts/chrome_host.js [--port 9222] [--user-data-dir DIR] [--chrome-arg=FLAG ...]
 */
const { launchBrowser } = require('../lib/dicabi');

const args = process.argv.slice(2);
const get = (flag, def) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : def; };
const port = get('--port', '9222');
const extraArgs = args.filter(a => a.startsWith('--chrome-arg=')).map(a => a.slice('--chrome-arg='.length));

(async () => {
  const browser = await launchBrowser({
    userDataDir: get('--user-data-dir', undefined),
    extraArgs: [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', ...extraArgs],
  });
  console.error(`${new Date().toISOString()} chrome host listening on 127.0.0.1:${port}`);
  browser.on('disconnected', () => { console.error(`${new Date().toISOString()} chrome closed, exiting`); process.exit(1); });
  const stop = () => browser.close().finally(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
})().catch(err => { console.error(err.stack || err.message); process.exit(1); });
