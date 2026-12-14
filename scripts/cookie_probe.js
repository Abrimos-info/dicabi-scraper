#!/usr/bin/env node
/**
 * Probe: open the DICABI search page in Chrome from one IP, pass the Cloudflare challenge and save the
 * cookies and the user-agent, so another client (scripts/curl_probe.py) can try to reuse them.
 *   node scripts/cookie_probe.js --source-ip 170.80.111.25 --out cookies.json
 * The file holds a session cookie: chmod 600, never in git.
 */
const fs = require('fs');
const { launchBrowser, solveChallenge } = require('../lib/dicabi');
const { startSourceProxy } = require('../lib/source-proxy');
const URL = 'https://dicabienlinea.minfin.gob.gt/dicabi_enlinea/ConsultaEdoMat.aspx';

const arg = f => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : null; };
const ip = arg('--source-ip'), out = arg('--out'), dir = arg('--user-data-dir');

(async () => {
  const sp = await startSourceProxy(ip);
  const browser = await launchBrowser({ proxy: sp.url, userDataDir: dir, extraArgs: ['--disable-gpu'] });
  const page = await browser.newPage();
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 }).catch(e => console.error('goto', e.message));
  let title = await page.title();
  if (/moment/i.test(title)) {
    const ok = await solveChallenge(page);
    console.error('challenge solved:', ok);
    title = await page.title();
  }
  const hasForm = !!(await page.$('#ctl00_ContentPlaceHolder1_ddlFiltro'));
  const cookies = await page.cookies();
  const ua = await browser.userAgent();
  fs.writeFileSync(out, JSON.stringify({ ip, ua, at: new Date().toISOString(), cookies }), { mode: 0o600 });
  console.error(`title="${title}" form=${hasForm} cookies=${cookies.map(c => c.name).join(',')}`);
  await browser.close();
  sp.close();
  process.exit(0);
})().catch(e => { console.error(e.stack || e.message); process.exit(1); });
