#!/usr/bin/env node
/**
 * Batch mode: query a list of NITs with one long-lived browser.
 *
 * Run one process per outgoing IP, each with its own shard of the input list.
 * The browser stays open between queries so the Cloudflare cookie is reused.
 * Output is appended as NDJSON. On restart, NITs already present in the output
 * are skipped, so the run resumes where it stopped.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { launchBrowser, connectBrowser, solveChallenge, buildOutput, queryNit, queryNitFetch, normalizeNit, validateNit, isEmptyOutput, setChallengeDeadline } = require('./lib/dicabi');
const { startSourceProxy } = require('./lib/source-proxy');
const { spawn } = require('child_process');

const USAGE = `Usage: node batch.js --input <nits.txt> --output <out.ndjson> [options]

Options:
  --input <file>          NIT list, one per line (with or without dash)
  --output <file>         NDJSON output, appended. Already present NITs are skipped
  --errors <file>         NDJSON error log (default: <output>.errors.ndjson)
  --shard <k/n>           Process only lines where index % n == k (default 0/1)
  --interval <seconds>    Minimum time between query starts (default 30)
  --retries <n>           Attempts per NIT on non-block errors (default 3)
  --source-ip <ip>        Send all traffic from this local IP (built-in proxy)
  --proxy <url>           Proxy for Chrome (--proxy-server), e.g. socks5://127.0.0.1:1080
  --user-data-dir <dir>   Chrome profile dir, keeps the Cloudflare cookie across restarts
  --max-backoff <seconds> Cap for the wait after a challenge or block (default 3600)
  --limit <n>             Stop after n successful queries (for tests)
  --pause-file <file>     Shared with the other IPs' processes: a challenge on any
                          of them pauses all for 5 min, doubling while it repeats
  --dump-dir <dir>        Where the HTML of empty reports goes (default <output>.vacios)
  --site-backoff <s>      Cap for the wait after a failure of the site itself, as a
                          maintenance page or a server error (default 600)
  --adaptive-steps <s,..> Slower intervals this IP moves up to, one step per challenge,
                          e.g. 14,20,30 (needs --pause-file). The pause after a challenge
                          stays at 5 min until the slowest step is reached, then it escalates.
                          Goes back one step after --adaptive-streak ok queries in a row.
                          The current interval is kept in <output>.interval
  --adaptive-streak <n>   Consecutive ok queries to go back one step (default 40)
  --challenge-deadline <s> Most seconds a Cloudflare challenge may take before the tab is
                          closed and the IP pauses (default 90)
  --restart-after <n>     Relaunch Chrome after n failures in a row that look like a sick
                          browser (no new tab, navigation timeouts). Default 3, 0 = never
  --max-chrome-mb <n>     Relaunch Chrome between queries when its processes use more than
                          n MB (PSS, Linux only). Checked every 30 queries. Default 0 = off
  --mode <navigate|fetch|form|curl> navigate (default): fill and submit the form in the tab.
                          curl: no browser. scripts/curl_fetcher.py (curl_cffi) sends the requests with a
                          new ASP.NET session per NIT, from --source-ip. Chrome opens only to get the
                          Cloudflare cookie at the start and after a challenge or a pause
                          form: navigate, answering the Crystal parameter form
                          (ExisteConduenios=True, then False if empty)
                          fetch: send the form with fetch() from the loaded tab
  --browser-url <url>     Use the Chrome that scripts/chrome_host.js keeps open (e.g.
                          http://127.0.0.1:9222) with its own context and this IP's proxy,
                          instead of launching one. --user-data-dir and the PSS valve do not apply
  --cookies-file <file>   For --mode curl: where Chrome saves the Cloudflare cookie for the helper
                          (default <output>.cookies.json, mode 600)
  --curl-python <python>  For --mode curl: python with curl_cffi and beautifulsoup4 installed
                          (default $CURL_PYTHON or python3)
  --block-resources       Abort image, font and media requests in the tab (less CPU)
  --chrome-arg <flag>     Extra Chrome flag (repeatable), e.g. --chrome-arg=--disable-gpu
  --done <file>           Extra NDJSON whose ids count as done (repeatable), e.g.
                          other shards' outputs or earlier runs
`;

function parseArgs(argv) {
  const opts = {
    shard: '0/1',
    interval: 30,
    retries: 3,
    maxBackoff: 3600,
    limit: Infinity,
    done: [],
    chromeArgs: [],
    mode: 'navigate',
    siteBackoff: 600,
    adaptiveSteps: '',
    adaptiveStreak: 40,
    challengeDeadline: 90,
    restartAfter: 3,
    maxChromeMb: 0,
  };
  const keys = {
    '--input': 'input', '--output': 'output', '--errors': 'errors',
    '--shard': 'shard', '--interval': 'interval', '--retries': 'retries',
    '--proxy': 'proxy', '--source-ip': 'sourceIp', '--user-data-dir': 'userDataDir',
    '--max-backoff': 'maxBackoff', '--limit': 'limit', '--done': 'done', '--mode': 'mode', '--pause-file': 'pauseFile', '--dump-dir': 'dumpDir', '--site-backoff': 'siteBackoff', '--adaptive-steps': 'adaptiveSteps', '--adaptive-streak': 'adaptiveStreak', '--challenge-deadline': 'challengeDeadline', '--restart-after': 'restartAfter', '--max-chrome-mb': 'maxChromeMb', '--browser-url': 'browserUrl', '--cookies-file': 'cookiesFile', '--curl-python': 'curlPython',
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--chrome-arg=')) { opts.chromeArgs.push(argv[i].slice('--chrome-arg='.length)); continue; }
    if (argv[i] === '--block-resources') { opts.blockResources = true; continue; }
    const key = keys[argv[i]];
    if (!key || i + 1 >= argv.length) {
      throw new Error(argv[i] === '--help' ? '' : `Unknown or incomplete option: ${argv[i]}`);
    }
    if (key === 'done') opts.done.push(argv[++i]);
    else opts[key] = argv[++i];
  }
  if (!opts.input || !opts.output) throw new Error('--input and --output are required');
  for (const k of ['interval', 'retries', 'maxBackoff', 'limit', 'siteBackoff', 'adaptiveStreak', 'challengeDeadline', 'restartAfter', 'maxChromeMb']) {
    opts[k] = Number(opts[k]);
    if (!(opts[k] >= 0)) throw new Error(`Invalid --${k}`);
  }
  const m = String(opts.shard).match(/^(\d+)\/(\d+)$/);
  if (!m || Number(m[1]) >= Number(m[2])) throw new Error(`Invalid --shard "${opts.shard}", expected k/n with k < n`);
  opts.shardIndex = Number(m[1]);
  opts.shardCount = Number(m[2]);
  if (!['navigate', 'fetch', 'form', 'curl'].includes(opts.mode)) throw new Error(`Invalid --mode "${opts.mode}"`);
  if (opts.proxy && opts.sourceIp) throw new Error('Use --proxy or --source-ip, not both');
  opts.cookiesFile = opts.cookiesFile || `${opts.output}.cookies.json`;
  opts.curlPython = opts.curlPython || process.env.CURL_PYTHON || 'python3';
  if (opts.mode === 'curl' && !opts.sourceIp) throw new Error('--mode curl needs --source-ip');
  opts.dumpDir = opts.dumpDir || `${opts.output}.vacios`;
  opts.errors = opts.errors || `${opts.output}.errors.ndjson`;
  return opts;
}

function log(msg) {
  process.stderr.write(`${new Date().toISOString()} ${msg}\n`);
}

/** Navigate and answer the parameter form: True first, False if that report is empty. */
async function queryWithForm(page, nit) {
  try {
    return await queryNit(page, nit, { answerPrompt: true });
  } catch (err) {
    if (!err.empty || !err.promptParams) throw err;
    log(`${nit} empty with ExisteConduenios=True, trying False`);
    page.__dicabiReady = false;
    return await queryNit(page, nit, { answerPrompt: 'false' });
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Add the ids found in an NDJSON file to `done`. Tolerates partial and non-JSON lines. */
async function readDone(file, done = new Set()) {
  if (!fs.existsSync(file)) return done;
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      // an empty report saved by an older version is not done
      if (obj.id && !(obj.idType && isEmptyOutput(obj))) done.add(obj.id);
    } catch {
      // partial line from a crash, the NIT gets queried again
    }
  }
  return done;
}

/**
 * Load the input, normalize, validate and dedupe the whole list, then keep this
 * shard by position. Sharding after dedupe means a NIT never lands in two shards.
 * Invalid NITs go to the error log only on the first run (empty log).
 */
function loadShard(opts, errFd, firstRun) {
  const lines = fs.readFileSync(opts.input, 'utf8').split(/\r?\n/);
  const seen = new Set();
  const all = [];
  let invalid = 0;
  let duplicates = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const nit = (line.includes('-') ? line : normalizeNit(line)).toUpperCase();
    if (!validateNit(nit)) {
      invalid++;
      if (firstRun) appendLine(errFd, { id: nit, input: line, error: 'invalid NIT', at: new Date().toISOString() });
      continue;
    }
    if (seen.has(nit)) { duplicates++; continue; }
    seen.add(nit);
    all.push(nit);
  }
  const nits = all.filter((_, index) => index % opts.shardCount === opts.shardIndex);
  return { nits, invalid, duplicates };
}

/**
 * Pause shared by the processes of all IPs, through a small JSON file:
 * {until: epoch ms, level, by, at}. A challenge on any IP pauses everyone for
 * 300 s * 2^level (up to --max-backoff). If the first queries after a pause
 * get challenged again, the level goes up. A success resets it.
 */
function readPause(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { until: 0, level: 0 };
  }
}

function writePause(file, p) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(p), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * PSS in MB of every process started with this --user-data-dir (the browser and its
 * children). Linux only. 0 when there is none or /proc cannot be read.
 */
function chromePssMb(userDataDir) {
  let kb = 0;
  let pids = [];
  try {
    pids = fs.readdirSync('/proc').filter(n => /^\d+$/.test(n));
  } catch {
    return 0;
  }
  for (const pid of pids) {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (!cmd.includes(`--user-data-dir=${userDataDir}\0`)) continue;
      const m = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').match(/^Pss:\s+(\d+)/m);
      if (m) kb += Number(m[1]);
    } catch {
      // the process ended or is not readable
    }
  }
  return Math.round(kb / 1024);
}

/** Append one line and flush to disk, so a crash loses at most the current NIT. */
function appendLine(fd, obj) {
  fs.writeSync(fd, JSON.stringify(obj) + '\n');
  fs.fsyncSync(fd);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err.message) process.stderr.write(`Error: ${err.message}\n\n`);
    process.stderr.write(USAGE);
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(path.resolve(opts.output)), { recursive: true });
  const outFd = fs.openSync(opts.output, 'a', 0o600);
  const errFd = fs.openSync(opts.errors, 'a', 0o600);
  const firstRun = fs.fstatSync(errFd).size === 0;

  // Times each NIT already failed for good (empty report, gave up after its attempts), counted over every
  // *.errors.ndjson next to the output, so it adds up across restarts and IPs. A challenge is not a failure of the NIT.
  const failCounts = new Map();
  const errDir = path.dirname(path.resolve(opts.errors));
  for (const f of fs.readdirSync(errDir).filter(n => n.endsWith('.errors.ndjson'))) {
    for (const line of fs.readFileSync(path.join(errDir, f), 'utf8').split('\n')) {
      if (!line.includes('"id"')) continue;
      try {
        const e = JSON.parse(line);
        if (!e.id || !(e.failures || e.kind === 'empty' || e.attempts)) continue;
        const prev = failCounts.get(e.id) || 0;
        // old lines have no counter: each one is a failure. New lines carry the running total
        failCounts.set(e.id, e.failures ? Math.max(prev, e.failures) : prev + 1);
      } catch {
        // partial line
      }
    }
  }
  const countFailure = id => { const n = (failCounts.get(id) || 0) + 1; failCounts.set(id, n); return n; };

  const done = await readDone(opts.output);
  const ownDone = done.size;
  for (const file of opts.done) {
    if (!fs.existsSync(file)) throw new Error(`--done file not found: ${file}`);
    await readDone(file, done);
  }
  if (opts.done.length) log(`${ownDone} ids in output, ${done.size - ownDone} more from --done files`);
  const { nits, invalid, duplicates } = loadShard(opts, errFd, firstRun);
  const pending = nits.filter(n => !done.has(n));
  log(`mode ${opts.mode}`);
  log(`shard ${opts.shard}: ${nits.length} NITs in shard (input had ${invalid} invalid, ${duplicates} duplicates), ${nits.length - pending.length} already done, ${pending.length} pending`);

  let sourceProxy = null;
  if (opts.sourceIp) {
    sourceProxy = await startSourceProxy(opts.sourceIp);
    opts.proxy = sourceProxy.url;
    log(`outgoing IP ${opts.sourceIp} via built-in proxy ${sourceProxy.url}`);
  }

  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      if (stopping) process.exit(130);
      stopping = true;
      log(`${sig} received, stopping after the current NIT`);
    });
  }

  setChallengeDeadline(opts.challengeDeadline * 1000);

  let browser = null;
  let page = null;
  // Close Chrome for good, even if it does not answer: ask nicely, then SIGKILL its process
  async function killBrowser() {
    const b = browser;
    browser = null;
    page = null;
    if (!b) return;
    const proc = b.process && b.process();
    await Promise.race([b.close().catch(() => {}), sleep(10000)]);
    if (proc && proc.exitCode === null && !proc.killed) proc.kill('SIGKILL');
  }
  // images, fonts and media are not needed to read the report: skipping them saves CPU
  async function prepareTab(tab) {
    if (opts.blockResources) {
      await tab.setRequestInterception(true);
      tab.on('request', req => {
        if (['image', 'font', 'media'].includes(req.resourceType())) req.abort().catch(() => {});
        else req.continue().catch(() => {});
      });
    }
    return tab;
  }
  async function ensurePage() {
    if (browser && browser.connected) {
      if (page && !page.isClosed()) return page;
      page = await prepareTab(await browser.newPage());
      return page;
    }
    if (browser) await killBrowser();
    browser = opts.browserUrl
      ? await connectBrowser({ url: opts.browserUrl, proxy: opts.proxy })
      : await launchBrowser({ proxy: opts.proxy, userDataDir: opts.userDataDir, extraArgs: opts.chromeArgs });
    page = await prepareTab(await browser.newPage());
    // a single tab: close anything Chrome opened on its own
    for (const other of await browser.pages()) {
      if (other !== page) await other.close().catch(() => {});
    }
    return page;
  }

  // ---- --mode curl: no browser per query. A python helper (scripts/curl_fetcher.py) sends the
  // requests; Chrome opens only to get the Cloudflare cookie and then closes.
  let helper = null;
  let needCookies = opts.mode === 'curl';
  function startHelper() {
    const proc = spawn(opts.curlPython, [path.join(__dirname, 'scripts', 'curl_fetcher.py'), '--ip', opts.sourceIp, '--cookies', opts.cookiesFile], { stdio: ['pipe', 'pipe', 'inherit'] });
    const h = { proc, waiting: null };
    readline.createInterface({ input: proc.stdout }).on('line', line => {
      const w = h.waiting;
      h.waiting = null;
      if (!w) return;
      try { w.resolve(JSON.parse(line)); } catch (e) { w.reject(e); }
    });
    proc.on('exit', () => {
      if (h.waiting) { h.waiting.reject(new Error('curl helper exited')); h.waiting = null; }
      if (helper === h) helper = null;
    });
    return h;
  }
  function helperCall(req, ms = 120000) {
    if (!helper) helper = startHelper();
    const h = helper;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { h.waiting = null; h.proc.kill('SIGKILL'); reject(new Error('curl helper timed out')); }, ms);
      h.waiting = { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } };
      h.proc.stdin.write(JSON.stringify(req) + '\n');
    });
  }
  function killHelper() {
    if (helper) { helper.proc.kill('SIGKILL'); helper = null; }
  }
  // Open Chrome, pass the Cloudflare challenge if there is one, save the cookies and close Chrome
  async function harvestCookies() {
    const t0 = Date.now();
    const b = await launchBrowser({ proxy: opts.proxy, userDataDir: opts.userDataDir, extraArgs: opts.chromeArgs });
    try {
      const pg = await b.newPage();
      await pg.goto('https://dicabienlinea.minfin.gob.gt/dicabi_enlinea/ConsultaEdoMat.aspx', { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {});
      if (/moment/i.test(await pg.title()) && !(await solveChallenge(pg))) {
        const err = new Error('challenge not solved while getting the cookie');
        err.kind = 'challenge';
        throw err;
      }
      if (!(await pg.$('#ctl00_ContentPlaceHolder1_ddlFiltro'))) {
        const err = new Error(`no search form while getting the cookie, title "${await pg.title()}"`);
        if (/permitido/i.test(await pg.content())) err.kind = 'geo';
        else err.kind = 'block';
        throw err;
      }
      const cookies = await pg.cookies();
      fs.writeFileSync(opts.cookiesFile, JSON.stringify({ ip: opts.sourceIp, ua: await b.userAgent(), at: new Date().toISOString(), cookies }), { mode: 0o600 });
      log(`cookie saved in ${Date.now() - t0}ms (${cookies.map(c => c.name).join(', ')})`);
    } finally {
      const proc = b.process && b.process();
      await Promise.race([b.close().catch(() => {}), sleep(10000)]);
      if (proc && proc.exitCode === null && !proc.killed) proc.kill('SIGKILL');
    }
  }
  async function queryCurl(nit) {
    if (needCookies || !fs.existsSync(opts.cookiesFile)) {
      await harvestCookies();
      needCookies = false;
      killHelper();
    }
    const r = await helperCall({ id: nit });
    if (r.error) {
      const err = new Error(r.error);
      if (r.kind) err.kind = r.kind;
      if (r.site) err.site = true;
      if (r.kind === 'challenge' || r.kind === 'block') needCookies = true;
      if (r.reload) killHelper();
      throw err;
    }
    if (r.message) return { id: nit, idType: 'NIT', properties: [], message: r.message, via: 'curl' };
    const output = buildOutput(nit, r.text);
    if (isEmptyOutput(output)) {
      const err = new Error('empty report: no name, matriculas or message');
      err.empty = true;
      err.html = r.text;
      throw err;
    }
    output.via = 'curl';
    return output;
  }

  let ok = 0;
  let failed = 0;
  let lastStart = 0;
  let backoff = 0;
  let sickStreak = 0; // failures in a row that look like a sick browser
  let lastValveCheck = 0;
  const startedAt = Date.now();

  // Adaptive interval: steps[0] is the base interval, the rest are slower. An IP that keeps
  // getting challenged moves up a step instead of sitting out long pauses, and comes back
  // down one step after a streak of ok queries. The current step survives restarts.
  const extra = String(opts.adaptiveSteps || '').split(',').map(Number).filter(n => n > opts.interval);
  const steps = [...new Set([opts.interval, ...extra])].sort((x, y) => x - y);
  const adaptive = steps.length > 1 && !!opts.pauseFile;
  const stateFile = `${opts.output}.interval`;
  let step = 0;
  let streak = 0;
  if (adaptive) {
    try {
      const saved = Number(fs.readFileSync(stateFile, 'utf8'));
      step = Math.max(0, steps.lastIndexOf(saved));
    } catch {
      // no saved step yet
    }
  }
  const curInterval = () => steps[step];
  const saveStep = () => { if (adaptive) fs.writeFileSync(stateFile, String(steps[step]), { mode: 0o600 }); };
  const setStep = (n, why) => {
    const was = steps[step];
    step = n;
    saveStep();
    log(`adaptive interval now ${steps[step]}s (was ${was}s): ${why}`);
  };
  if (adaptive) {
    saveStep();
    log(`adaptive interval: steps ${steps.join(', ')} s, starting at ${curInterval()} s, back one step after ${opts.adaptiveStreak} ok in a row`);
  }

  for (let i = 0; i < pending.length && !stopping && ok < opts.limit; ) {
    const nit = pending[i];

    const wait = lastStart + curInterval() * 1000 - Date.now();
    if (wait > 0) await sleep(wait);
    if (opts.pauseFile) {
      const p = readPause(opts.pauseFile);
      if (p.until > Date.now()) {
        log(`shared pause (level ${p.level}, set by ${p.by}) until ${new Date(p.until).toISOString()}`);
        while (!stopping && Date.now() < readPause(opts.pauseFile).until) await sleep(5000);
        // refresh the search page after the pause
        if (page) page.__dicabiReady = false;
        if (opts.mode === 'curl') needCookies = true; // the cookie may have expired meanwhile
      }
    }
    if (stopping) break;
    lastStart = Date.now();

    if (opts.maxChromeMb > 0 && opts.userDataDir && browser && ok > 0 && ok % 30 === 0 && ok !== lastValveCheck) {
      lastValveCheck = ok;
      const mb = chromePssMb(opts.userDataDir);
      if (mb > opts.maxChromeMb) {
        log(`chrome uses ${mb} MB (limit ${opts.maxChromeMb}), relaunching it`);
        await killBrowser();
      }
    }

    const queryStart = Date.now();
    let attempt = 0;
    let result = null;
    let lastErr = null;
    while (attempt < opts.retries && !stopping) {
      attempt++;
      try {
        if (opts.mode === 'curl') {
          result = await queryCurl(nit);
        } else if (opts.mode === 'fetch') {
          try {
            result = await queryNitFetch(await ensurePage(), nit);
          } catch (err) {
            if (!err.empty) throw err;
            // DICABI sometimes answers fetch with the Crystal parameter prompt;
            // the same NIT often works navigating, so try that once in this tab
            log(`${nit} empty by fetch, trying once navigating`);
            page.__dicabiReady = false; // the tab leaves the search form
            result = await queryWithForm(page, nit);
            result.via = result.parameterForm ? 'parameterForm' : 'navigate';
          }
        } else if (opts.mode === 'form') {
          const pg = await ensurePage();
          pg.__dicabiReady = false;
          result = await queryWithForm(pg, nit);
        } else {
          result = await queryNit(await ensurePage(), nit);
        }
        break;
      } catch (err) {
        lastErr = err;
        if (err.kind || err.empty) break; // handled below, not retried in place
        log(`${nit} attempt ${attempt}/${opts.retries} failed: ${err.message}`);
        // a broken page or browser gets replaced on the next attempt
        if (page) await page.close().catch(() => {});
        page = null;
        if (/Failed to open a new tab|Target\.createTarget|Navigation timeout|Target closed|Session closed|Protocol error|timed out/i.test(err.message)) {
          sickStreak++;
          if (opts.restartAfter > 0 && sickStreak >= opts.restartAfter) {
            log(`${sickStreak} failures in a row that look like a sick browser, relaunching Chrome`);
            await killBrowser();
            sickStreak = 0;
          }
        }
        if (attempt < opts.retries) await sleep(curInterval() * 1000);
      }
    }

    if (result) {
      log(`${nit} ok ${Date.now() - queryStart}ms${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
      result.scrapedAt = new Date().toISOString();
      if (failCounts.get(nit)) result.priorFailures = failCounts.get(nit); // failed this many runs before it worked
      appendLine(outFd, result);
      ok++;
      backoff = 0;
      sickStreak = 0;
      streak++;
      if (adaptive && step > 0 && streak >= opts.adaptiveStreak) {
        setStep(step - 1, `${streak} ok in a row`);
        streak = 0;
      }
      if (opts.pauseFile) {
        const p = readPause(opts.pauseFile);
        // only a success of the IP that set the pause resets it: the others
        // may be fine while that one is still being challenged
        const me = opts.sourceIp || opts.shard;
        if ((p.level || p.until) && p.until < Date.now() && p.by === me) writePause(opts.pauseFile, { until: 0, level: 0 });
      }
      i++;
    } else if (lastErr && lastErr.kind === 'geo') {
      appendLine(errFd, { id: nit, error: lastErr.message, kind: 'geo', at: new Date().toISOString() });
      log(`geo-blocked: ${lastErr.message} Stopping, this IP cannot reach DICABI.`);
      process.exitCode = 3;
      break;
    } else if (lastErr && lastErr.empty) {
      // keep the HTML to see what DICABI answered, and leave the NIT pending
      fs.mkdirSync(opts.dumpDir, { recursive: true, mode: 0o700 });
      if (lastErr.html) fs.writeFileSync(path.join(opts.dumpDir, `${nit}.html`), lastErr.html, { mode: 0o600 });
      appendLine(errFd, { id: nit, error: lastErr.message, kind: 'empty', failures: countFailure(nit), at: new Date().toISOString() });
      log(`${nit} empty report, HTML saved in ${opts.dumpDir}`);
      failed++;
      i++;
    } else if (lastErr && lastErr.kind === 'challenge' && opts.pauseFile) {
      // pause every IP; escalate if the last pause ended less than 10 min ago
      const now = Date.now();
      const p = readPause(opts.pauseFile);
      streak = 0;
      if (p.until <= now) {
        // with adaptive steps, a challenge first moves this IP to a slower interval and
        // the pause stays flat. Only at the slowest step does the pause escalate.
        let flat = false;
        if (adaptive && step < steps.length - 1) {
          setStep(step + 1, 'challenge');
          flat = true;
        }
        // escalate if the last pause ended less than 10 min ago and nobody reset it
        const level = !flat && p.until && now - p.until < 10 * 60 * 1000 ? (p.level || 0) + 1 : 0;
        const seconds = Math.min(300 * 2 ** level, opts.maxBackoff);
        writePause(opts.pauseFile, { until: now + seconds * 1000, level, by: opts.sourceIp || opts.shard, at: new Date(now).toISOString() });
        log(`challenge on ${nit}: ${lastErr.message} Pausing all IPs ${seconds}s (level ${level}).`);
        appendLine(errFd, { id: nit, error: lastErr.message, kind: 'challenge', pauseSeconds: seconds, level, at: new Date(now).toISOString() });
      } else {
        log(`challenge on ${nit} during a shared pause, waiting with the others.`);
      }
      if (page) page.__dicabiReady = false;
    } else if (lastErr && lastErr.kind) {
      streak = 0;
      // challenge or block: keep the same NIT and wait longer each time.
      // A failure of the site itself (maintenance, server error) is not a punishment
      // from Cloudflare, so its wait is capped lower (--site-backoff).
      const cap = lastErr.site ? Math.min(opts.siteBackoff, opts.maxBackoff) : opts.maxBackoff;
      backoff = Math.min(backoff ? backoff * 2 : 300, cap);
      appendLine(errFd, { id: nit, error: lastErr.message, kind: lastErr.kind, backoffSeconds: backoff, at: new Date().toISOString() });
      log(`${lastErr.site ? 'site error' : lastErr.kind} on ${nit}: ${lastErr.message} Waiting ${backoff}s.`);
      await sleep(backoff * 1000);
    } else if (lastErr) {
      // gave up on this NIT for this run, a restart tries it again
      appendLine(errFd, { id: nit, error: lastErr.message, attempts: attempt, failures: countFailure(nit), at: new Date().toISOString() });
      failed++;
      i++;
    }

    const handled = ok + failed;
    if (handled > 0 && handled % 50 === 0 && result) {
      const hours = (Date.now() - startedAt) / 3600000;
      log(`progress: ${ok} ok, ${failed} failed, ${pending.length - i} left, ${Math.round(ok / hours)}/h`);
    }
  }

  log(`done: ${ok} ok, ${failed} failed, ${pending.length - ok - failed} not processed`);
  // exit code 10: went through the whole list, not stopped by a signal, the limit or a geo block
  if (!stopping && !process.exitCode && ok < opts.limit && ok + failed >= pending.length) process.exitCode = 10;
  killHelper();
  if (browser) await browser.close().catch(() => {});
  if (sourceProxy) sourceProxy.close();
  fs.closeSync(outFd);
  fs.closeSync(errFd);
}

main().then(() => process.exit(process.exitCode || 0), err => {
  log(`Fatal: ${err.stack || err.message}`);
  process.exit(1);
});
