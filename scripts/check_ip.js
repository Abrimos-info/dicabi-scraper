#!/usr/bin/env node
/**
 * Opens the DICABI search page from a given source IP and says what came back.
 *
 *   xvfb-run -a node scripts/check_ip.js 170.80.111.22
 *
 * Prints one JSON line: {ip, title, form, challenge, geoBlocked, region, ray}.
 * Exit code 0 when the search form loads, 1 otherwise. A Cloudflare challenge
 * gets about 20 s to solve itself before it counts as a failure.
 */

const { launchBrowser } = require('../lib/dicabi');
const { startSourceProxy } = require('../lib/source-proxy');

const URL = 'https://dicabienlinea.minfin.gob.gt/dicabi_enlinea/ConsultaEdoMat.aspx';
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const ip = process.argv[2];
  if (!ip) {
    process.stderr.write('Usage: node scripts/check_ip.js <source-ip>\n');
    process.exit(2);
  }
  const proxy = await startSourceProxy(ip);
  const browser = await launchBrowser({
    proxy: proxy.url,
    extraArgs: ['--disable-features=site-per-process,IsolateOrigins', '--disable-gpu'],
  });
  let info = { ip, error: 'no page' };
  try {
    const page = await browser.newPage();
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    for (let i = 0; i < 5; i++) {
      info = await page.evaluate(ipAddress => {
        const text = document.body ? document.body.innerText || '' : '';
        const html = document.documentElement.innerHTML || '';
        const ray = html.match(/Ray\s*ID[:\s]*([a-f0-9]+)/i);
        const region = text.match(/Regi[oó]n:\s*([A-Z]{2})\b/i);
        return {
          ip: ipAddress,
          title: document.title,
          form: !!document.querySelector('#ctl00_ContentPlaceHolder1_ddlFiltro'),
          challenge: /Just a moment|Un momento/i.test(document.title),
          geoBlocked: /Sitio no permitido/i.test(text),
          region: region ? region[1].toUpperCase() : null,
          ray: ray ? ray[1] : null,
        };
      }, ip);
      if (info.form || info.geoBlocked || (!info.challenge && info.ray)) break;
      await sleep(5000);
    }
  } finally {
    await browser.close();
    proxy.close();
  }
  process.stdout.write(JSON.stringify(info) + '\n');
  process.exit(info.form ? 0 : 1);
}

main().catch(err => {
  process.stdout.write(JSON.stringify({ ip: process.argv[2], error: err.message }) + '\n');
  process.exit(1);
});
