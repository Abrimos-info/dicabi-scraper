#!/usr/bin/env node
/**
 * Probe: when DICABI answers with the Crystal Reports parameter prompt instead
 * of the report, fill the prompt as a person would and submit it with the
 * page's own submitParameterValues(), then see if a report comes back.
 *
 *   node scripts/prompt_probe.js --source-ip 170.80.111.20 NIT [NIT ...]
 *
 * Prints one JSON line per NIT and combination, without names or DPI.
 */

const { launchBrowser, buildOutput } = require('../lib/dicabi');
const { startSourceProxy } = require('../lib/source-proxy');

const URL = 'https://dicabienlinea.minfin.gob.gt/dicabi_enlinea/ConsultaEdoMat.aspx';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const T = '-1';
const F = '0';

// ExisteConduenios x ExisteDuenioEnConduenio
const COMBOS = [[T, T], [T, F], [F, T], [F, F]];

async function search(page, nit) {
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

const viewerText = page => page.evaluate(() => {
  const v = document.querySelector('[id*="CrystalReportViewer"]');
  return (v || document.body).innerText;
});

async function main() {
  const argv = process.argv.slice(2);
  let sourceIp = null;
  if (argv[0] === '--source-ip') { sourceIp = argv[1]; argv.splice(0, 2); }
  const proxy = sourceIp ? await startSourceProxy(sourceIp) : null;
  const browser = await launchBrowser({ proxy: proxy && proxy.url, extraArgs: ['--disable-features=site-per-process,IsolateOrigins', '--disable-gpu'] });
  const page = await browser.newPage();
  try {
    for (const nit of argv) {
      for (const [conduenios, duenioEnConduenio] of COMBOS) {
        const combo = { ExisteConduenios: conduenios === T, ExisteDuenioEnConduenio: duenioEnConduenio === T };
        const line = { nit: nit.replace(/\d(?=\d{2})/g, '*'), combo };
        try {
          await search(page, nit);
          const hasPrompt = await page.$('select[name="EsConsultaGeneral0DiscreteValue"]');
          if (!hasPrompt) {
            const out = buildOutput(nit, await viewerText(page));
            line.sinPrompt = true;
            line.matriculas = out.matriculas.length;
            line.conNombre = !!out.name;
            console.log(JSON.stringify(line));
            break; // this NIT did not give the prompt this time, no need to try combinations
          }
          await page.evaluate((nit, c, d) => {
            document.querySelector('select[name="EsConsultaGeneral0DiscreteValue"]').value = '-1';
            document.querySelector('input[name="Usuario1DiscreteValue"]').value = 'Consulta Pública';
            document.querySelector('select[name="ExisteConduenios2DiscreteValue"]').value = c;
            document.querySelector('select[name="ExisteDuenioEnConduenio3DiscreteValue"]').value = d;
            document.querySelector('input[name="NITConduenio4DiscreteValue"]').value = nit;
          }, nit, conduenios, duenioEnConduenio);
          await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {}),
            page.evaluate(() => submitParameterValues()), // eslint-disable-line no-undef
          ]);
          await sleep(2000);
          const text = await viewerText(page);
          const out = buildOutput(nit, text);
          line.promptOtraVez = /Parameter Field/i.test(text);
          line.matriculas = out.matriculas.length;
          line.conNombre = !!out.name;
          line.mensaje = (text.match(/No se tienen[^\n]{0,60}/) || [null])[0];
          line.largoTexto = text.length;
        } catch (e) {
          line.error = e.message.slice(0, 150);
        }
        console.log(JSON.stringify(line));
        await sleep(20000);
      }
    }
  } finally {
    await browser.close();
    if (proxy) proxy.close();
  }
}

main().then(() => process.exit(0), e => { console.error(e.stack); process.exit(1); });
