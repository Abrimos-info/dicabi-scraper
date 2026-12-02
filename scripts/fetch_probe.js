#!/usr/bin/env node
/**
 * Probe: query DICABI with fetch() from an already loaded tab, without navigating.
 *
 * The page loads once (Cloudflare cookie). Each NIT is then two POSTs of the
 * ASP.NET form (filter postback, search) plus one per extra report page, sent
 * from inside the page so they carry Chrome's cookies and TLS fingerprint.
 * The report viewer of the response is put in a hidden div of the live page to
 * read its innerText, so parseReport gets the same text as with navigation.
 *
 *   node scripts/fetch_probe.js --source-ip 170.80.111.18 NIT [NIT ...] > out.ndjson
 */

const { launchBrowser, buildOutput } = require('../lib/dicabi');
const { startSourceProxy } = require('../lib/source-proxy');

const URL = 'https://dicabienlinea.minfin.gob.gt/dicabi_enlinea/ConsultaEdoMat.aspx';

// Runs inside the page. Returns {message}, {text, pages} or {error, kind}.
async function queryInPage(nit, debug) {
  const dumps = [];
  const P = 'ctl00$ContentPlaceHolder1$';
  const parse = html => new DOMParser().parseFromString(html, 'text/html');
  const blockOf = (status, html) => {
    const ray = html.match(/Ray\s*ID[:\s]*([a-f0-9]+)/i);
    if (!ray && status < 400) return null;
    let kind = 'block';
    if (/Sitio no permitido/i.test(html)) kind = 'geo';
    else if (/Just a moment/i.test(html)) kind = 'challenge';
    return { error: `${kind} HTTP ${status}${ray ? ` (Ray ID: ${ray[1]})` : ''}`, kind };
  };
  const post = async (doc, set, omitSubmits = true) => {
    const form = doc.forms[0];
    const fd = new FormData();
    for (const el of form.elements) {
      if (!el.name || el.disabled) continue;
      if (omitSubmits && (el.type === 'submit' || el.type === 'image' || el.type === 'button')) continue;
      if ((el.type === 'checkbox' || el.type === 'radio') && !el.checked) continue;
      fd.append(el.name, el.value);
    }
    for (const [k, v] of Object.entries(set)) fd.set(k, v);
    const action = new window.URL(form.getAttribute('action') || location.href, location.href).href;
    const res = await fetch(action, { method: 'POST', body: new URLSearchParams(fd), credentials: 'include' });
    const html = await res.text();
    if (debug) dumps.push({ status: res.status, sent: [...new URLSearchParams(fd).keys()], html });
    return { status: res.status, html };
  };
  // A submit button as the browser sends it: image buttons send name.x / name.y
  const click = btn => btn.type === 'image'
    ? { [btn.name + '.x']: '10', [btn.name + '.y']: '10' }
    : { [btn.name]: btn.value };
  const viewerText = doc => {
    const v = doc.querySelector('[id*="CrystalReportViewer"]') || doc.body;
    v.querySelectorAll('img, script').forEach(n => n.remove());
    const box = document.createElement('div');
    box.style.cssText = 'position:absolute;left:-20000px;top:0;width:1366px';
    box.appendChild(document.importNode(v, true));
    document.body.appendChild(box);
    const t = box.innerText;
    box.remove();
    return t;
  };

  // 1. Filter postback, from the live page's form
  let r = await post(document, { __EVENTTARGET: P + 'ddlFiltro', __EVENTARGUMENT: '', [P + 'ddlFiltro']: 'Nit igual a' });
  let b = blockOf(r.status, r.html);
  if (b) return b;
  let doc = parse(r.html);
  if (!doc.querySelector('#ctl00_ContentPlaceHolder1_txtDatoBuscar')) return { error: 'no search box after filter postback' };

  // 2. Search
  r = await post(doc, { __EVENTTARGET: '', __EVENTARGUMENT: '', [P + 'txtDatoBuscar']: nit, ...click(doc.querySelector('#ctl00_ContentPlaceHolder1_btnVerEstado')) });
  b = blockOf(r.status, r.html);
  if (b) return b;
  doc = parse(r.html);
  const msg = doc.querySelector('#ctl00_ContentPlaceHolder1_lblMensaje');
  if (msg && msg.textContent.trim()) return { message: msg.textContent.trim(), dumps };

  const pageInfo = (doc.body.textContent || '').match(/(\d+)\s*\/\s*(\d+)/);
  const total = pageInfo ? parseInt(pageInfo[2]) : 1;
  let text = viewerText(doc);

  // 3. Extra pages: the viewer's "next" button
  const nextName = P + 'CrystalReportViewer1$ctl02$ctl06';
  for (let pg = 2; pg <= total; pg++) {
    const btn = doc.querySelector(`input[name="${nextName}"]`);
    if (!btn) break;
    r = await post(doc, { __EVENTTARGET: '', __EVENTARGUMENT: '', ...click(btn) });
    b = blockOf(r.status, r.html);
    if (b) return b;
    doc = parse(r.html);
    text += '\n' + viewerText(doc);
  }
  return { text, pages: total, dumps };
}

async function main() {
  const argv = process.argv.slice(2);
  let sourceIp = null;
  if (argv[0] === '--source-ip') { sourceIp = argv[1]; argv.splice(0, 2); }
  const proxy = sourceIp ? await startSourceProxy(sourceIp) : null;
  const browser = await launchBrowser({ proxy: proxy && proxy.url });
  try {
    const page = await browser.newPage();
    const t0 = Date.now();
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    process.stderr.write(`page loaded in ${Date.now() - t0} ms, title "${await page.title()}"\n`);
    const interval = Number(process.env.PROBE_INTERVAL || 30) * 1000;
    let last = 0;
    for (const nit of argv) {
      const wait = last + interval - Date.now();
      if (wait > 0) await new Promise(res => setTimeout(res, wait));
      last = Date.now();
      const t = Date.now();
      let r;
      try {
        r = await page.evaluate(queryInPage, nit, !!process.env.PROBE_DUMP);
        if (process.env.PROBE_DUMP && r.dumps) {
          const fs = require('fs');
          r.dumps.forEach((d, i) => fs.writeFileSync(`${process.env.PROBE_DUMP}/${nit}-${i}.html`, `<!-- status ${d.status} sent ${d.sent.join(',')} -->\n` + d.html, { mode: 0o600 }));
        }
      } catch (e) {
        r = { error: e.message };
      }
      let out;
      if (r.error) out = { id: nit, error: r.error, kind: r.kind };
      else if (r.message) out = { id: nit, idType: 'NIT', properties: [], message: r.message };
      else out = buildOutput(nit, r.text);
      process.stdout.write(JSON.stringify(out) + '\n');
      process.stderr.write(`##T ${nit} ${r.error ? 'error' : 'ok'} ${Date.now() - t}ms${r.pages ? ` pages=${r.pages}` : ''}\n`);
    }
  } finally {
    await browser.close();
    if (proxy) proxy.close();
  }
}

main().catch(e => { process.stderr.write(`Fatal: ${e.stack}\n`); process.exit(1); });
