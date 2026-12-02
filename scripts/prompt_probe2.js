#!/usr/bin/env node
/**
 * Probe 2 for the Crystal parameter prompt.
 *   1. NIT B (gives the prompt when navigating): fill ExisteConduenios=False,
 *      ExisteDuenioEnConduenio=False and record the POST the browser sends.
 *   2. NIT A (gives the report when navigating): navigate and keep the report.
 *   3. NIT A through fetch: when the prompt comes back, send the recorded
 *      prompt fields and compare the report with the one from step 2.
 *   4. NIT B through fetch with the same fields, compared with step 1's report.
 *
 *   node scripts/prompt_probe2.js --source-ip 170.80.111.20 NIT_A NIT_B
 *
 * Prints field names, counts and comparisons, never names or DPI.
 */

const { launchBrowser, buildOutput } = require('../lib/dicabi');
const { startSourceProxy } = require('../lib/source-proxy');

const URL = 'https://dicabienlinea.minfin.gob.gt/dicabi_enlinea/ConsultaEdoMat.aspx';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PARAMS = /EsConsultaGeneral|Usuario|ExisteConduenios|ExisteDuenioEnConduenio|NITConduenio|crprompt|__EVENT/;

async function navigateSearch(page, nit) {
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(() => {}),
    page.select('#ctl00_ContentPlaceHolder1_ddlFiltro', 'Nit igual a'),
  ]);
  await page.waitForSelector('#ctl00_ContentPlaceHolder1_txtDatoBuscar', { timeout: 10000 });
  await page.type('#ctl00_ContentPlaceHolder1_txtDatoBuscar', nit, { delay: 30 });
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {}),
    page.click('#ctl00_ContentPlaceHolder1_btnVerEstado'),
  ]);
  await sleep(1500);
}

async function navigateAllPages(page) {
  const pageText = () => page.evaluate(() => {
    const v = document.querySelector('[id*="CrystalReportViewer"]');
    return (v || document.body).innerText;
  });
  const info = await page.evaluate(() => {
    const m = document.body.innerText.match(/(\d+)\s*\/\s*(\d+)/);
    return m ? parseInt(m[2]) : 1;
  });
  let text = await pageText();
  const next = 'input[name="ctl00$ContentPlaceHolder1$CrystalReportViewer1$ctl02$ctl06"]';
  for (let pg = 2; pg <= info; pg++) {
    const btn = await page.$(next);
    if (!btn) break;
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {}), btn.click()]);
    await sleep(1500);
    text += '\n' + await pageText();
  }
  return text;
}

// Runs in the page: fetch search, and if the prompt comes back, send `promptFields`.
async function fetchWithPrompt(nit, promptFields) {
  const P = 'ctl00$ContentPlaceHolder1$';
  const parse = html => new DOMParser().parseFromString(html, 'text/html');
  const formData = doc => {
    const fd = new URLSearchParams();
    for (const el of doc.forms[0].elements) {
      if (!el.name || el.disabled) continue;
      if (['submit', 'image', 'button'].includes(el.type)) continue;
      if ((el.type === 'checkbox' || el.type === 'radio') && !el.checked) continue;
      fd.append(el.name, el.value);
    }
    return fd;
  };
  const post = async (doc, set) => {
    const fd = formData(doc);
    for (const [k, v] of Object.entries(set)) fd.set(k, v);
    const action = new window.URL(doc.forms[0].getAttribute('action') || location.href, location.href).href;
    const res = await fetch(action, { method: 'POST', body: fd, credentials: 'include', signal: AbortSignal.timeout(60000) });
    return parse(await res.text());
  };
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
  let doc = await post(document, { __EVENTTARGET: P + 'ddlFiltro', __EVENTARGUMENT: '', [P + 'ddlFiltro']: 'Nit igual a' });
  const btn = doc.querySelector('#ctl00_ContentPlaceHolder1_btnVerEstado');
  doc = await post(doc, { __EVENTTARGET: '', __EVENTARGUMENT: '', [P + 'txtDatoBuscar']: nit, [btn.name + '.x']: '10', [btn.name + '.y']: '10' });
  const hadPrompt = !!doc.querySelector('select[name="EsConsultaGeneral0DiscreteValue"]');
  if (hadPrompt) doc = await post(doc, promptFields);
  const stillPrompt = !!doc.querySelector('select[name="EsConsultaGeneral0DiscreteValue"]');
  const m = (doc.body.textContent || '').match(/(\d+)\s*\/\s*(\d+)/);
  const total = m ? parseInt(m[2]) : 1;
  let text = viewerText(doc);
  const nextName = P + 'CrystalReportViewer1$ctl02$ctl06';
  for (let pg = 2; pg <= total; pg++) {
    const nb = doc.querySelector(`input[name="${nextName}"]`);
    if (!nb) break;
    doc = await post(doc, nb.type === 'image' ? { __EVENTTARGET: '', __EVENTARGUMENT: '', [nextName + '.x']: '5', [nextName + '.y']: '5' } : { [nextName]: nb.value });
    text += '\n' + viewerText(doc);
  }
  return { hadPrompt, stillPrompt, text, total };
}

const summary = out => ({ conNombre: !!out.name, conDpi: !!out.dpi, matriculas: out.matriculas.length, propiedades: out.matriculas.reduce((s, m) => s + m.properties.length, 0), condueños: out.matriculas.reduce((s, m) => s + (m.coOwners ? m.coOwners.length : 0), 0) });

async function main() {
  const argv = process.argv.slice(2);
  let sourceIp = null;
  if (argv[0] === '--source-ip') { sourceIp = argv[1]; argv.splice(0, 2); }
  const [nitA, nitB] = argv;
  const proxy = sourceIp ? await startSourceProxy(sourceIp) : null;
  const browser = await launchBrowser({ proxy: proxy && proxy.url, extraArgs: ['--disable-features=site-per-process,IsolateOrigins', '--disable-gpu'] });
  const page = await browser.newPage();
  try {
    // 1. record the prompt POST for NIT B
    await navigateSearch(page, nitB);
    if (!(await page.$('select[name="EsConsultaGeneral0DiscreteValue"]'))) {
      console.log('NIT B no dio el formulario esta vez, no se puede capturar el envío');
      return;
    }
    await page.evaluate(nit => {
      document.querySelector('select[name="EsConsultaGeneral0DiscreteValue"]').value = '-1';
      document.querySelector('input[name="Usuario1DiscreteValue"]').value = 'Consulta Pública';
      document.querySelector('select[name="ExisteConduenios2DiscreteValue"]').value = '0';
      document.querySelector('select[name="ExisteDuenioEnConduenio3DiscreteValue"]').value = '0';
      document.querySelector('input[name="NITConduenio4DiscreteValue"]').value = nit;
    }, nitB);
    let body = null;
    const onReq = req => { if (req.method() === 'POST' && req.postData()) body = req.postData(); };
    page.on('request', onReq);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {}),
      page.evaluate(() => submitParameterValues()), // eslint-disable-line no-undef
    ]);
    page.off('request', onReq);
    await sleep(1500);
    const outBnav = buildOutput(nitB, await navigateAllPages(page));
    const sent = new URLSearchParams(body || '');
    const promptFieldsB = {};
    for (const [k, v] of sent) if (PARAMS.test(k)) promptFieldsB[k] = v;
    console.log('1. campos del envío del formulario:', JSON.stringify(Object.fromEntries(Object.entries(promptFieldsB).map(([k, v]) => [k, v === nitB ? '<NIT>' : v]))));
    console.log('   informe B navegando con False/False:', JSON.stringify(summary(outBnav)));
    await sleep(15000);

    // 2. NIT A navigating
    await navigateSearch(page, nitA);
    const promptA = !!(await page.$('select[name="EsConsultaGeneral0DiscreteValue"]'));
    const outAnav = buildOutput(nitA, await navigateAllPages(page));
    console.log('2. NIT A navegando: formulario', promptA, JSON.stringify(summary(outAnav)));
    await sleep(15000);

    // 3. NIT A through fetch with the recorded fields
    const fieldsFor = nit => Object.fromEntries(Object.entries(promptFieldsB).map(([k, v]) => [k, v === nitB ? nit : v]));
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    const rA = await page.evaluate(fetchWithPrompt, nitA, fieldsFor(nitA));
    const outAfetch = buildOutput(nitA, rA.text);
    console.log('3. NIT A por fetch: formulario', rA.hadPrompt, 'sigue el formulario', rA.stillPrompt, JSON.stringify(summary(outAfetch)), 'IGUAL a navegando:', JSON.stringify(outAfetch) === JSON.stringify(outAnav));
    await sleep(15000);

    // 4. NIT B through fetch with the recorded fields
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    const rB = await page.evaluate(fetchWithPrompt, nitB, fieldsFor(nitB));
    const outBfetch = buildOutput(nitB, rB.text);
    console.log('4. NIT B por fetch: formulario', rB.hadPrompt, 'sigue el formulario', rB.stillPrompt, JSON.stringify(summary(outBfetch)), 'IGUAL a navegando con False/False:', JSON.stringify(outBfetch) === JSON.stringify(outBnav));
  } finally {
    await browser.close();
    if (proxy) proxy.close();
  }
}

main().then(() => process.exit(0), e => { console.error(e.stack); process.exit(1); });
