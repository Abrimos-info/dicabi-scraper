const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());

const URL = 'https://dicabienlinea.minfin.gob.gt/dicabi_enlinea/ConsultaEdoMat.aspx';
const TIMEOUT = 60000;

/**
 * Clean unicode RTL/invisible markers and trim whitespace.
 */
function clean(s) {
  return s.replace(/[\u200e\u200f\u200b\u200c\u200d\ufeff]/g, '').replace(/\u00a0/g, ' ').trim();
}

function parseNumber(s) {
  const cleaned = s.replace(/,/g, '').trim();
  const num = parseFloat(cleaned);
  return isNaN(num) ? null : num;
}

const COLUMN_HEADERS = [
  'FECHA', 'DECLAR', 'ORD', 'NOMBRE O', 'NOMBRE', 'DIRECCION',
  'No. REGISTRO:', 'No. REGISTRO', 'REGISTRO:', 'REGISTRO',
  'FINCA', 'FOLIO', 'LIBRO', 'DE.', 'EXTENSION',
  'EN MTS 2.', 'EN MTS 2', 'EN MTS',
  'VALOR FINCA', 'QUETZALES', 'PROCEDENCIA',
  'VALOR', 'TERRENO', 'CONSTRUCCION',
  'AREA MTS 2', 'AREA MTS', 'CULTIVOS',
  'OPERAC', 'No.',
];

function isColumnHeader(line) {
  return COLUMN_HEADERS.some(h => line === h || line === h + ':');
}

function isDate(line) {
  return /^\d{2}\/\d{2}\/\d{4}$/.test(line);
}

function isDashes(line) {
  return /^-{3,}$/.test(line);
}

/**
 * Parse the Crystal Reports text output into structured data.
 */
function parseReport(rawText, queriedNit) {
  // Clean and filter empty lines
  const allLines = rawText.split('\n').map(clean);
  const lines = allLines.filter(l => l.length > 0);

  const result = {
    name: null,
    dpi: null,
    registeredOwner: null,
    registeredOwnerNit: null,
    note: null,
    matriculas: [],
    totalExtensionMts2: null,
    totalValueQuetzales: null,
  };

  // Check for co-owner note
  const noteLine = lines.find(l => l.startsWith('NOTA:'));
  if (noteLine) {
    result.note = noteLine.replace(/^NOTA:\s*/, '');
  }

  // Find registered owner (DUEÑO in the report)
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].match(/^DUE.O:$/)) {
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        if (lines[j] !== 'NIT:' && lines[j].match(/[A-Z]{2,}/) && !isDashes(lines[j])) {
          result.registeredOwner = lines[j];
          break;
        }
      }
      break;
    }
  }

  // Find registered owner NIT
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === 'NIT:') {
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        if (lines[j].match(/^\d+[-]\d+$/) || lines[j].match(/^\d+[-][A-Z]$/)) {
          result.registeredOwnerNit = lines[j];
          break;
        }
      }
      break;
    }
  }

  // Find DPI
  for (const line of lines) {
    if (line.match(/^\d{4}\s+\d{5}\s+\d{4}$/)) {
      result.dpi = line;
      break;
    }
  }

  // Resolve the queried person's name after co-owners are parsed (deferred below)

  // Find all date line indices (DD/MM/YYYY)
  const dateIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (isDate(lines[i])) dateIndices.push(i);
  }

  // Dates come in pairs: [fechaDeclar, fechaOperac]
  // Between each pair is "extension" (a number)
  // Format: fechaDeclar, extension, fechaOperac, finca, folio, libro,
  //         valorFinca, de, procedencia, ordinal, valorTerreno,
  //         valorConstruccion, areaConstruccion, valorCultivos
  // Before the first date of each property is the address block

  // Group dates into pairs
  const datePairs = [];
  for (let i = 0; i < dateIndices.length - 1; i++) {
    const idx1 = dateIndices[i];
    const idx2 = dateIndices[i + 1];
    // fechaDeclar and fechaOperac are separated by exactly one number (extension)
    if (idx2 - idx1 === 2) {
      datePairs.push({ fechaDeclIdx: idx1, fechaOperIdx: idx2 });
      i++; // skip the second date
    }
  }

  // Find MATRICULA sections
  const matriculaSections = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === 'MATRICULA:' && i + 1 < lines.length) {
      const id = lines[i + 1];
      if (id.match(/^\d{2}[A-Z ]\d+$/)) {
        // Find end of section
        let end = lines.length;
        for (let j = i + 2; j < lines.length; j++) {
          if (lines[j].startsWith('TOTAL MATRICULA') || lines[j] === 'MATRICULA:') {
            end = j;
            break;
          }
        }
        matriculaSections.push({ id, startIdx: i + 2, endIdx: end });
      }
    }
  }

  // For each matricula, find properties using date pairs
  for (const section of matriculaSections) {
    const matricula = { id: section.id, properties: [], coOwners: [] };

    // Parse co-owners: scan for NIT/name pairs in the section
    // These appear after CONDUEÑOS: label, but also as continuations after page breaks
    function parseCoOwnerBlock(startIdx, endIdx) {
      let k = startIdx;
      while (k < endIdx) {
        const line = lines[k];
        // A NIT-like value followed by a name on the next line
        if (line.match(/^\d+[-]\d+$/) || line.match(/^\d+[-][A-Z]$/)) {
          const coOwnerNit = line;
          if (k + 1 < endIdx && lines[k + 1].match(/[A-Z]{2,}/)) {
            if (!matricula.coOwners.some(e => e.nit === coOwnerNit)) {
              matricula.coOwners.push({ nit: coOwnerNit, name: lines[k + 1] });
            }
            k += 2;
            continue;
          }
        }
        // Skip labels like "NIT :", "-", "DPI:", "CONDUEÑOS:"
        if (line === 'NIT :' || line === '-' || line === 'DPI:' ||
            line === 'CONDUEÑOS:' || line === 'CONDUE\u00d1OS:') {
          k++;
          continue;
        }
        // Stop at column headers or dates (we've left the co-owner block)
        if (isColumnHeader(line) || isDate(line)) break;
        // Skip page-break noise lines (headers, footers, etc.)
        k++;
      }
    }

    // First pass: labeled CONDUEÑOS section
    for (let j = section.startIdx; j < section.endIdx; j++) {
      if (lines[j] === 'CONDUEÑOS:' || lines[j] === 'CONDUE\u00d1OS:') {
        parseCoOwnerBlock(j + 1, section.endIdx);
        break;
      }
    }

    // Second pass: pick up continuation co-owners from page breaks
    // Page-break noise (headers like FECHA, dates) causes parseCoOwnerBlock to stop early,
    // so scan the full pre-property range looking only for NIT/name pairs
    const firstDateInSection = datePairs.find(
      dp => dp.fechaDeclIdx > section.startIdx && dp.fechaDeclIdx < section.endIdx
    );
    const scanEnd = firstDateInSection ? firstDateInSection.fechaDeclIdx : section.endIdx;
    for (let k = section.startIdx; k < scanEnd - 1; k++) {
      const line = lines[k];
      if ((line.match(/^\d+[-]\d+$/) || line.match(/^\d+[-][A-Z]$/)) &&
          lines[k + 1].match(/[A-Z]{2,}/) &&
          !matricula.coOwners.some(e => e.nit === line)) {
        matricula.coOwners.push({ nit: line, name: lines[k + 1] });
      }
    }

    // Find date pairs within this section
    const sectionPairs = datePairs.filter(
      dp => dp.fechaDeclIdx > section.startIdx && dp.fechaDeclIdx < section.endIdx
    );

    for (let pi = 0; pi < sectionPairs.length; pi++) {
      const pair = sectionPairs[pi];

      // Address: lines between previous property end and this date pair start
      // that aren't column headers, dashes, or numeric
      const addrStart = pi === 0
        ? section.startIdx
        : sectionPairs[pi - 1].fechaOperIdx + 1;

      const addressParts = [];
      for (let j = addrStart; j < pair.fechaDeclIdx; j++) {
        const l = lines[j];
        if (!isColumnHeader(l) && !isDashes(l) && !l.match(/^\d/) && l.length > 1) {
          addressParts.push(l);
        }
      }

      const address = addressParts
        .join(' ')
        // Remove page-break artifacts (Crystal Reports header/footer noise)
        .replace(/Nota Importante:.*?gratuita\.\s*/gi, '')
        .replace(/Main Report\s*/g, '')
        .replace(/Consulta realizada por el usuario:?\s*Consulta P[uú]blica\s*/g, '')
        .replace(/Guatemala C\.A\.\s*/g, '')
        .replace(/Miniterio de Finanzas P[uú]blicas\s*/g, '')
        .replace(/PAGINA:\s*/g, '')
        .replace(/HORA\s+Usuario\s*/g, '')
        .replace(/Consulta P[uú]blica\s*/g, '')
        .replace(/DE:\s*/g, '')
        .replace(/ESTADO MATRICULAR\s*/g, '')
        .replace(/MATRICULA FISCAL-DICABI\s*/g, '')
        .replace(/NOTA:.*?inmuebles:\s*/g, '')
        // Remove co-owner blocks: "NAME NIT : - DPI:" patterns repeated
        .replace(/CONDUEÑOS:[\s\S]*?(?=(?:FECHA|EDIF|LOTE|CASA|TERRENO|FINCA|BODEGA|APTO|DEPTO|PARQUEO|RESTO|LOCAL|SOLAR|PARCELA|\d{2}\/\d{2}\/\d{4}))/gi, '')
        .replace(/[\w\u00C0-\u024F\s,.()'"]+\s+NIT\s*:\s*-?\s*DPI:\s*/g, '')
        .replace(/NIT\s*:\s*-?\s*DPI:\s*/g, '')
        .replace(/\(\s*/g, '(')
        .replace(/\s*\)/g, ')')
        .replace(/\s+/g, ' ')
        .replace(/^[,\s]+|[,\s]+$/g, '')
        .trim();

      // Data: lines from fechaDeclar to next property address or section end
      const dataEnd = pi + 1 < sectionPairs.length
        ? sectionPairs[pi + 1].fechaDeclIdx
        : section.endIdx;

      // Collect all data values from fechaDeclar to dataEnd
      // But stop collecting numeric values if we hit address text for next property
      const dataLines = [];
      for (let j = pair.fechaDeclIdx; j < dataEnd; j++) {
        const l = lines[j];
        if (isDashes(l) || isColumnHeader(l)) continue;
        // Stop if we hit text that looks like next address
        if (!l.match(/^\d/) && !l.match(/^\d{2}[A-Z]\d{6}$/) && l.match(/[A-Z]{2,}/) && dataLines.length > 3) {
          break;
        }
        dataLines.push(l);
      }

      // Parse data values positionally
      // Expected order after address:
      //   fechaDeclar, extension, fechaOperac, finca, folio, libro,
      //   valorFinca, de, procedencia, ordinal, valorTerreno,
      //   valorConstruccion, areaConstruccion, valorCultivos
      const property = { direccion: address || null };

      // Filter out dashes and headers from dataLines
      const vals = dataLines.filter(v => !isDashes(v) && !isColumnHeader(v));

      let vi = 0;
      // fechaDeclaracion
      if (vi < vals.length && isDate(vals[vi])) { property.fechaDeclaracion = vals[vi]; vi++; }
      // extension
      if (vi < vals.length) { property.extensionMts2 = parseNumber(vals[vi]); vi++; }
      // fechaOperacion
      if (vi < vals.length && isDate(vals[vi])) { property.fechaOperacion = vals[vi]; vi++; }
      // finca (can be alphanumeric like "31E")
      if (vi < vals.length) { property.finca = vals[vi].trim(); vi++; }
      // folio
      if (vi < vals.length) { const n = parseNumber(vals[vi]); if (n !== null) { property.folio = n; vi++; } }
      // libro
      if (vi < vals.length) { const n = parseNumber(vals[vi]); if (n !== null) { property.libro = n; vi++; } }
      // valorFinca
      if (vi < vals.length) { const n = parseNumber(vals[vi]); if (n !== null) { property.valorFincaQuetzales = n; vi++; } }
      // de (skip)
      if (vi < vals.length) { vi++; }
      // procedencia
      if (vi < vals.length && vals[vi].match(/^\d{2}[A-Z ]\d{4,6}$/)) { property.procedencia = vals[vi]; vi++; }
      // ordinal (skip)
      if (vi < vals.length) { vi++; }
      // valorTerreno
      if (vi < vals.length) { property.valorTerreno = parseNumber(vals[vi]); vi++; }
      // valorConstruccion
      if (vi < vals.length) { property.valorConstruccion = parseNumber(vals[vi]); vi++; }
      // areaConstruccion
      if (vi < vals.length) { property.areaConstruccionMts2 = parseNumber(vals[vi]); vi++; }
      // valorCultivos
      if (vi < vals.length) { property.valorCultivos = parseNumber(vals[vi]); vi++; }

      matricula.properties.push(property);
    }

    // Merge with existing matricula of the same ID (multi-page reports)
    const existing = result.matriculas.find(m => m.id === matricula.id);
    if (existing) {
      existing.properties.push(...matricula.properties);
      for (const co of matricula.coOwners) {
        if (!existing.coOwners.some(e => e.nit === co.nit)) {
          existing.coOwners.push(co);
        }
      }
    } else {
      result.matriculas.push(matricula);
    }
  }

  // Extract totals
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('TOTALES DE LAS MATRICULAS')) {
      const nums = [];
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        if (isDashes(lines[j])) break;
        const n = parseNumber(lines[j]);
        if (n !== null) nums.push(n);
      }
      if (nums.length >= 1) result.totalExtensionMts2 = nums[0];
      if (nums.length >= 2) result.totalValueQuetzales = nums[1];
      break;
    }
  }

  // Resolve the queried person's name
  if (queriedNit && result.registeredOwnerNit === queriedNit) {
    // The queried NIT is the registered owner
    result.name = result.registeredOwner;
  } else if (queriedNit) {
    // Look for the queried NIT in co-owners across all matriculas
    for (const m of result.matriculas) {
      const match = m.coOwners.find(co => co.nit === queriedNit);
      if (match) {
        result.name = match.name;
        break;
      }
    }
  }
  // Fallback: if we couldn't find the queried NIT in co-owners, use registered owner
  if (!result.name) {
    result.name = result.registeredOwner;
  }

  return result;
}

/**
 * Check if the current page is a Cloudflare block/rate-limit page.
 * Returns the block details if detected, null otherwise.
 * kind: 'geo' (MINFIN "Sitio no permitido" page, blocked by client region),
 * 'challenge' (Cloudflare "Just a moment..." interstitial) or 'block' (anything else).
 */
async function checkCloudflareBlock(page) {
  return page.evaluate(() => {
    const text = document.body.innerText || '';
    const html = document.documentElement.innerHTML || '';
    const rayMatch = html.match(/Ray\s*ID[:\s]*([a-f0-9]+)/i) ||
                     text.match(/Ray\s*ID[:\s]*([a-f0-9]+)/i);
    if (rayMatch) {
      const regionMatch = text.match(/Regi[oó]n:\s*([A-Z]{2})\b/i);
      let kind = 'block';
      if (/Sitio no permitido/i.test(text)) kind = 'geo';
      else if (/Just a moment|Un momento/i.test(document.title)) kind = 'challenge';
      return {
        kind,
        rayId: rayMatch[1],
        region: regionMatch ? regionMatch[1].toUpperCase() : null,
        text: text.substring(0, 500),
      };
    }
    return null;
  });
}

/**
 * Build the error for a detected block. `where` describes the step, e.g. " after select postback".
 */
function blockError(block, where = '') {
  let err;
  if (block.kind === 'geo') {
    err = new Error(`Geo-blocked by DICABI firewall${where}: region ${block.region || 'unknown'} not allowed (Ray ID: ${block.rayId}).`);
  } else if (block.kind === 'challenge') {
    err = new Error(`Cloudflare challenge not solved${where} (Ray ID: ${block.rayId}).`);
  } else {
    err = new Error(`Blocked by Cloudflare${where} (Ray ID: ${block.rayId}). Try again later.`);
  }
  err.kind = block.kind;
  err.rayId = block.rayId;
  return err;
}

/**
 * Launch the browser. It must be non-headless: the WAF blocks headless Chrome.
 * opts.proxy: proxy URL for --proxy-server. opts.userDataDir: profile dir, keeps
 * the Cloudflare cookie across restarts.
 */
/**
 * A profile from a run that was killed has exit_type "Crashed" and a saved
 * session, and Chrome reopens those tabs on the next launch: in the 2026-12-02
 * run each Chrome came up with 17 tabs, several on DICABI with a Cloudflare
 * challenge. Drop the saved session (cookies stay) and mark the exit as normal.
 */
function resetProfileSession(userDataDir) {
  const fs = require('fs');
  const path = require('path');
  fs.rmSync(path.join(userDataDir, 'Default', 'Sessions'), { recursive: true, force: true });
  const prefsFile = path.join(userDataDir, 'Default', 'Preferences');
  try {
    const prefs = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
    prefs.profile = { ...(prefs.profile || {}), exit_type: 'Normal', exited_cleanly: true };
    prefs.session = { ...(prefs.session || {}), restore_on_startup: 5 }; // 5: new tab page
    fs.writeFileSync(prefsFile, JSON.stringify(prefs));
  } catch {
    // no profile yet, or unreadable: Chrome creates a fresh one
  }
}

async function launchBrowser(opts = {}) {
  if (opts.userDataDir) resetProfileSession(opts.userDataDir);
  const args = ['--no-sandbox', '--disable-setuid-sandbox'];
  if (opts.proxy) args.push(`--proxy-server=${opts.proxy}`);
  if (opts.extraArgs) args.push(...opts.extraArgs);
  return puppeteer.launch({
    headless: false,
    args,
    userDataDir: opts.userDataDir,
    // puppeteer waits 180 s by default for any DevTools call. On a choked machine one
    // evaluate() on a frozen page then holds the whole query for minutes.
    protocolTimeout: opts.protocolTimeout || 60000,
  });
}

/**
 * Use a browser that another process keeps open (scripts/chrome_host.js) instead of launching
 * one: connect to it and open a private context for this IP, with its own proxy. Several batch
 * runs, one per IP, then share one Chrome (one browser process, one GPU process, one set of
 * utility processes) instead of each paying for their own. Returns an object that answers like
 * the part of a Browser that batch.js uses. The cookies live in the context, so they do not
 * survive a restart of this process.
 */
async function connectBrowser({ url, proxy, protocolTimeout = 60000 }) {
  const res = await fetch(`${url.replace(/\/$/, '')}/json/version`, { signal: AbortSignal.timeout(10000) });
  const { webSocketDebuggerUrl } = await res.json();
  const browser = await puppeteer.connect({ browserWSEndpoint: webSocketDebuggerUrl, protocolTimeout, defaultViewport: null });
  const ctx = await browser.createBrowserContext(proxy ? { proxyServer: proxy } : {});
  return {
    get connected() { return browser.connected; },
    newPage: () => ctx.newPage(),
    pages: () => ctx.pages(),
    process: () => null,
    close: async () => {
      await ctx.close().catch(() => {});
      await browser.disconnect().catch(() => {});
    },
  };
}

/**
 * Query one NIT on an open page and return the result object.
 * Throws on blocks (err.kind is 'geo', 'challenge' or 'block') and site errors.
 */
/**
 * Give a Cloudflare challenge the chance to solve itself, as a browser does:
 * wait on the page, and if it is still there, reload and wait again.
 * Returns true when the page is no longer blocked. A block or geo page is not
 * waited for. Each round waits up to `wait` ms, `rounds` rounds (reloads between).
 */
function logChallenge(msg) {
  process.stderr.write(`${new Date().toISOString()} challenge: ${msg}\n`);
}

// Total wall-clock a challenge may take, in ms. A challenge solves in about 20 s. On an
// overloaded machine each step stalls and it took 250 to 500 s, holding CPU the other
// browsers needed (2026-12-10). Past the deadline the tab is closed.
let challengeDeadlineMs = 90000;
function setChallengeDeadline(ms) {
  challengeDeadlineMs = ms;
}

async function solveChallenge(page, opts = {}) {
  const state = { cancelled: false };
  let timer;
  const limit = new Promise(resolve => {
    timer = setTimeout(() => resolve('deadline'), opts.deadline || challengeDeadlineMs);
  });
  const result = await Promise.race([solveChallengeSteps(page, opts, state), limit]);
  clearTimeout(timer);
  if (result === 'deadline') {
    state.cancelled = true;
    logChallenge(`gave up after ${Math.round((opts.deadline || challengeDeadlineMs) / 1000)}s, closing the tab`);
    await Promise.race([page.close().catch(() => {}), new Promise(resolve => setTimeout(resolve, 5000))]);
    return false;
  }
  return result;
}

async function solveChallengeSteps(page, { rounds = 3, wait = 15000 } = {}, state = { cancelled: false }) {
  const t0 = Date.now();
  for (let round = 0; round < rounds; round++) {
    if (state.cancelled) return false;
    if (round > 0) {
      logChallenge(`still there after ${Math.round((Date.now() - t0) / 1000)}s, reload ${round}/${rounds - 1}`);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: TIMEOUT }).catch(() => {});
    } else {
      logChallenge(`waiting for it to solve itself (title "${await Promise.resolve().then(() => page.title()).catch(() => '?')}")`);
    }
    const end = Date.now() + wait;
    while (Date.now() < end) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (state.cancelled) return false;
      let block;
      try {
        block = await checkCloudflareBlock(page);
      } catch {
        continue; // the page is navigating, check again
      }
      if (!block) {
        logChallenge(`solved after ${Math.round((Date.now() - t0) / 1000)}s`);
        return true;
      }
      if (block.kind !== 'challenge') {
        logChallenge(`turned into ${block.kind} (Ray ID: ${block.rayId})`);
        return false;
      }
    }
  }
  logChallenge(`not solved after ${Math.round((Date.now() - t0) / 1000)}s`);
  return false;
}

/**
 * Throw for a block. For a challenge, first try to solve it: if it goes away,
 * throw a `solved` error so queryNit starts the NIT again on a clean page.
 */
async function failOnBlock(page, block, where) {
  if (block.kind === 'challenge' && await solveChallenge(page)) {
    const err = new Error(`challenge solved${where}`);
    err.solved = true;
    throw err;
  }
  throw blockError(block, where);
}

/**
 * Query one NIT on an open page and return the result object.
 * A challenge that solves itself restarts the NIT (up to 3 times).
 * Throws on blocks (err.kind is 'geo', 'challenge' or 'block') and site errors.
 */
async function queryNit(page, taxId, opts = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await queryNitOnce(page, taxId, opts);
    } catch (err) {
      if (!err.solved || attempt >= 3) {
        if (err.solved) { err.kind = 'challenge'; err.message = 'Cloudflare challenge keeps coming back'; }
        throw err;
      }
    }
  }
}

async function queryNitOnce(page, taxId, opts = {}) {
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: TIMEOUT });

  const cfBlock = await checkCloudflareBlock(page);
  if (cfBlock) {
    await failOnBlock(page, cfBlock, '');
  }

  const title = await page.title();
  if (title.includes('No disponible') || title.includes('Error')) {
    throw new Error(`Site is currently unavailable: "${title}"`);
  }

  // Select "Nit igual a" — triggers ASP.NET postback
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(() => {}),
    page.select('#ctl00_ContentPlaceHolder1_ddlFiltro', 'Nit igual a'),
  ]);

  const cfBlockSelect = await checkCloudflareBlock(page);
  if (cfBlockSelect) {
    await failOnBlock(page, cfBlockSelect, ' after select postback');
  }

  await page.waitForSelector('#ctl00_ContentPlaceHolder1_txtDatoBuscar', { timeout: 10000 });

  // Type tax ID
  await page.click('#ctl00_ContentPlaceHolder1_txtDatoBuscar');
  await page.type('#ctl00_ContentPlaceHolder1_txtDatoBuscar', taxId, { delay: 50 });

  // Submit
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: TIMEOUT }).catch(() => {}),
    page.click('#ctl00_ContentPlaceHolder1_btnVerEstado'),
  ]);

  await new Promise(resolve => setTimeout(resolve, 2000));

  const cfBlockPost = await checkCloudflareBlock(page);
  if (cfBlockPost) {
    await failOnBlock(page, cfBlockPost, ' after form submission');
  }

  const postTitle = await page.title();
  if (postTitle.includes('No disponible')) {
    const err = new Error('Request was blocked by the website firewall. Try again later.');
    err.kind = 'block';
    throw err;
  }

  // Crystal Reports parameter form (its "prompt") instead of the report:
  // answer it if asked to. From the 2026-12-02 probes: with ExisteConduenios=False
  // the report comes back but lists no co-owners. The 2026-12-10 probe: with True
  // (NITConduenio = the holder) the report lists the co-owner in 2 of 3 cases and
  // is empty in the third, so answerPrompt=true tries True and answerPrompt='false'
  // is the fallback for an empty report. The report then always
  // carries the "figura unicamente como copropietario" note, even for a NIT whose
  // normal report does not, so that note goes to parameterFormNote, not note.
  let promptParams = null;
  if (opts.answerPrompt && await page.$('select[name="EsConsultaGeneral0DiscreteValue"]')) {
    promptParams = { EsConsultaGeneral: true, Usuario: 'Consulta Pública', ExisteConduenios: opts.answerPrompt !== 'false', ExisteDuenioEnConduenio: false, NITConduenio: taxId };
    await page.evaluate(p => {
      const set = (sel, v) => { const el = document.querySelector(sel); if (el) el.value = v; };
      set('select[name="EsConsultaGeneral0DiscreteValue"]', p.EsConsultaGeneral ? '-1' : '0');
      set('input[name="Usuario1DiscreteValue"]', p.Usuario);
      set('select[name="ExisteConduenios2DiscreteValue"]', p.ExisteConduenios ? '-1' : '0');
      set('select[name="ExisteDuenioEnConduenio3DiscreteValue"]', p.ExisteDuenioEnConduenio ? '-1' : '0');
      set('input[name="NITConduenio4DiscreteValue"]', p.NITConduenio);
    }, promptParams);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: TIMEOUT }).catch(() => {}),
      page.evaluate(() => submitParameterValues()), // eslint-disable-line no-undef
    ]);
    await new Promise(resolve => setTimeout(resolve, 2000));
    const cfBlockPrompt = await checkCloudflareBlock(page);
    if (cfBlockPrompt) await failOnBlock(page, cfBlockPrompt, ' after answering the parameter prompt');
  }

  // Check for "no data" message
  const messageEl = await page.$('#ctl00_ContentPlaceHolder1_lblMensaje');
  if (messageEl) {
    const message = await page.evaluate(el => el.textContent.trim(), messageEl);
    if (message) {
      return {
        id: taxId,
        idType: 'NIT',
        properties: [],
        message: message,
      };
    }
  }

  // Extract report text — handle multi-page reports
  let bodyText = '';

  // Get total pages from the viewer (format: "1 / N")
  const pageInfo = await page.evaluate(() => {
    const text = document.body.innerText;
    const match = text.match(/(\d+)\s*\/\s*(\d+)/);
    return match ? { current: parseInt(match[1]), total: parseInt(match[2]) } : null;
  });

  const totalPages = pageInfo ? pageInfo.total : 1;

  // Get text from first page
  bodyText += await page.evaluate(() => {
    const viewer = document.querySelector('[id*="CrystalReportViewer"]');
    return (viewer || document.body).innerText;
  });

  // Navigate through remaining pages if multi-page
  // Crystal Reports viewer nav buttons use name attributes (not id):
  //   ctl01=first, ctl04=prev, ctl05=next, ctl06=last
  // ctl04=first, ctl05=prev, ctl06=next, ctl07=last
  const nextBtnSelector = 'input[name="ctl00$ContentPlaceHolder1$CrystalReportViewer1$ctl02$ctl06"]';

  for (let pg = 2; pg <= totalPages; pg++) {
    const nextBtn = await page.$(nextBtnSelector);
    if (!nextBtn) break;

    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: TIMEOUT }).catch(() => {}),
      nextBtn.click(),
    ]);
    await new Promise(resolve => setTimeout(resolve, 2000));

    const cfBlockPage = await checkCloudflareBlock(page);
    if (cfBlockPage) {
      await failOnBlock(page, cfBlockPage, ` on page ${pg} of ${totalPages}`);
    }

    bodyText += '\n' + await page.evaluate(() => {
      const viewer = document.querySelector('[id*="CrystalReportViewer"]');
      return (viewer || document.body).innerText;
    });
  }

  const output = buildOutput(taxId, bodyText);
  if (isEmptyOutput(output)) {
    const e = emptyError(taxId, await page.content());
    if (promptParams) e.promptParams = promptParams;
    throw e;
  }
  if (promptParams) {
    output.parameterForm = promptParams;
    if (output.note) {
      output.parameterFormNote = output.note;
      delete output.note;
    }
  }
  return output;
}

function normalizeNit(input) {
  const stripped = input.replace(/[\s-]/g, '');
  if (stripped.length < 2) return input;
  // Insert dash before the last character (check digit)
  return stripped.slice(0, -1) + '-' + stripped.slice(-1);
}

function validateNit(nit) {
  const stripped = nit.replace(/-/g, '');
  if (stripped.length < 2) return false;
  const base = stripped.slice(0, -1);
  const checkChar = stripped.slice(-1).toUpperCase();
  const checkValue = checkChar === 'K' ? 10 : parseInt(checkChar);
  if (isNaN(checkValue)) return false;
  // Modulo 11 algorithm
  let sum = 0;
  for (let i = 0; i < base.length; i++) {
    const digit = parseInt(base[i]);
    if (isNaN(digit)) return false;
    sum += digit * (base.length + 1 - i);
  }
  return (11 - (sum % 11)) % 11 === checkValue;
}

/** True when a report gave nothing: no name, no matriculas and no message. */
function isEmptyOutput(out) {
  return !out.message && !(out.matriculas && out.matriculas.length) && !out.name;
}

function emptyError(taxId, html) {
  const err = new Error('empty report: no name, matriculas or message');
  err.empty = true;
  err.html = html;
  return err;
}

/**
 * Build the output object from the report text of one NIT.
 * Shared by queryNit and scripts/parse_raw.js (text fetched by another browser).
 */
function buildOutput(taxId, bodyText) {
  const report = parseReport(bodyText, taxId);

  const output = {
    id: taxId,
    idType: 'NIT',
    name: report.name,
    dpi: report.dpi,
  };

  if (report.note) output.note = report.note;

  output.matriculas = report.matriculas.map(m => {
    const mat = { id: m.id };
    // Include registered owner at matricula level when it differs from queried NIT
    if (report.registeredOwnerNit && report.registeredOwnerNit !== taxId) {
      mat.registeredOwner = { name: report.registeredOwner, nit: report.registeredOwnerNit };
    }
    mat.properties = m.properties;
    if (m.coOwners && m.coOwners.length > 0) mat.coOwners = m.coOwners;
    return mat;
  });

  output.totalExtensionMts2 = report.totalExtensionMts2;
  output.totalValueQuetzales = report.totalValueQuetzales;

  return output;
}

/**
 * Fetch mode: the page stays on the search form and each NIT is sent as
 * fetch() POSTs from inside it (filter postback, search, one per extra report
 * page). No navigation and no rendering of the viewer, much less memory and
 * 1-4 s per NIT. The requests carry Chrome's cookies and TLS fingerprint, but
 * their Sec-Fetch-* headers are not a navigation's (see docs/2026-12-01-memoria-tres-chrome.md).
 */
// Runs inside the page (page.evaluate). Returns {message}, {text, pages} or {error, kind}.
async function queryInPage(nit) {
  const P = 'ctl00$ContentPlaceHolder1$';
  const parse = html => new DOMParser().parseFromString(html, 'text/html');
  const blockOf = (status, html) => {
    const ray = html.match(/Ray\s*ID[:\s]*([a-f0-9]+)/i);
    if (!ray && status < 400) return null;
    let kind = 'block';
    if (/Sitio no permitido/i.test(html)) kind = 'geo';
    else if (/Just a moment|Un momento/i.test(html)) kind = 'challenge';
    // a 5xx is the site (or its origin behind Cloudflare, as 520) failing, not Cloudflare blocking us
    return { error: `${kind} HTTP ${status}${ray ? ` (Ray ID: ${ray[1]})` : ''}`, kind, site: kind === 'block' && status >= 500 };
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
    // without a timeout a POST DICABI never answers would hang the NIT forever
    const res = await fetch(action, { method: 'POST', body: new URLSearchParams(fd), credentials: 'include', signal: AbortSignal.timeout(60000) });
    const html = await res.text();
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
  if (!document.forms[0] || !document.querySelector('#ctl00_ContentPlaceHolder1_ddlFiltro')) {
    // Cloudflare pages ("Just a moment", "Se requiere atencion", "Attention Required") are blocks.
    // Anything else (maintenance page, ASP.NET error page whose title is the exception) is the site failing.
    const cloudflare = /Just a moment|Un momento|atenci[oó]n|attention|cloudflare/i.test(document.title);
    return { error: `live page is not the search form ("${document.title}")`, kind: /Just a moment|Un momento/i.test(document.title) ? 'challenge' : 'block', reload: true, site: !cloudflare };
  }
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
  if (msg && msg.textContent.trim()) return { message: msg.textContent.trim() };

  const firstHtml = r.html;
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
  return { text, pages: total, html: firstHtml };
}

async function loadSearchPage(page) {
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: TIMEOUT });
  const block = await checkCloudflareBlock(page);
  if (block && !(block.kind === 'challenge' && await solveChallenge(page))) {
    throw blockError(block, ' loading the search page');
  }
  page.__dicabiReady = true;
}

async function queryNitFetch(page, taxId) {
  if (!page.__dicabiReady) await loadSearchPage(page);
  let r = await page.evaluate(queryInPage, taxId);
  if (r.error && r.reload && r.kind !== 'challenge') {
    // the tab lost the search form: reload it and try once more. After a
    // challenge the caller pauses first, the reload happens on the next NIT.
    await loadSearchPage(page);
    r = await page.evaluate(queryInPage, taxId);
  }
  if (r.error) {
    // reload the page next time: it renews the Cloudflare cookie and the form state
    page.__dicabiReady = false;
    const err = new Error(r.error);
    if (r.kind) err.kind = r.kind;
    if (r.site) err.site = true;
    throw err;
  }
  if (r.message) return { id: taxId, idType: 'NIT', properties: [], message: r.message };
  const output = buildOutput(taxId, r.text);
  if (isEmptyOutput(output)) throw emptyError(taxId, r.html);
  return output;
}

module.exports = {
  setChallengeDeadline,
  isEmptyOutput,
  solveChallenge,
  queryNitFetch,
  buildOutput,
  launchBrowser,
  connectBrowser,
  queryNit,
  parseReport,
  normalizeNit,
  validateNit,
};
