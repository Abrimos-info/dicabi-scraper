#!/usr/bin/env python3
"""
DICABI with Scrapling (StealthySession, real Chrome, solve_cloudflare).

Same flow as lib/dicabi.js queryNit, but it only returns the raw report text.
Parse it with scripts/parse_raw.js. One session per process, one page per NIT
(fetch opens it and closes it, so the report renderer is freed each time).

    python3 scripts/scrapling_probe.py --proxy socks5://127.0.0.1:1018 \\
        --interval 30 NIT [NIT ...] > raw.ndjson
    node scripts/parse_raw.js < raw.ndjson > out.ndjson

Options:
    --proxy URL           proxy for Chrome
    --user-data-dir DIR   persistent profile (keeps the Cloudflare cookie)
    --interval S          minimum seconds between query starts (default 30)
    --light               disable_resources plus flags that cut renderers and GPU
"""

import argparse, json, re, sys, time
from datetime import datetime, timezone

URL = "https://dicabienlinea.minfin.gob.gt/dicabi_enlinea/ConsultaEdoMat.aspx"
SEL_FILTER = "#ctl00_ContentPlaceHolder1_ddlFiltro"
SEL_INPUT = "#ctl00_ContentPlaceHolder1_txtDatoBuscar"
SEL_SUBMIT = "#ctl00_ContentPlaceHolder1_btnVerEstado"
SEL_MESSAGE = "#ctl00_ContentPlaceHolder1_lblMensaje"
SEL_NEXT = 'input[name="ctl00$ContentPlaceHolder1$CrystalReportViewer1$ctl02$ctl06"]'

BLOCK_JS = r"""() => {
  const text = document.body ? document.body.innerText || '' : '';
  const html = document.documentElement.innerHTML || '';
  const ray = html.match(/Ray\s*ID[:\s]*([a-f0-9]+)/i) || text.match(/Ray\s*ID[:\s]*([a-f0-9]+)/i);
  if (!ray) return null;
  let kind = 'block';
  if (/Sitio no permitido/i.test(text)) kind = 'geo';
  else if (/Just a moment/i.test(document.title)) kind = 'challenge';
  return { kind, rayId: ray[1] };
}"""
VIEWER_TEXT_JS = """() => {
  const v = document.querySelector('[id*="CrystalReportViewer"]');
  return (v || document.body).innerText;
}"""
PAGES_JS = r"""() => {
  const m = document.body.innerText.match(/(\d+)\s*\/\s*(\d+)/);
  return m ? parseInt(m[2]) : 1;
}"""


class Blocked(Exception):
    pass


def check_block(page, where):
    b = page.evaluate(BLOCK_JS)
    if b:
        raise Blocked(f"{b['kind']}{where} (Ray ID: {b['rayId']})")


def query(page, nit):
    check_block(page, "")
    with page.expect_navigation(wait_until="domcontentloaded", timeout=15000):
        page.select_option(SEL_FILTER, "Nit igual a")
    check_block(page, " after select postback")
    page.wait_for_selector(SEL_INPUT, timeout=10000)
    page.fill(SEL_INPUT, nit)
    with page.expect_navigation(wait_until="domcontentloaded", timeout=60000):
        page.click(SEL_SUBMIT)
    page.wait_for_timeout(2000)
    check_block(page, " after form submission")

    msg = page.locator(SEL_MESSAGE)
    if msg.count():
        text = (msg.first.text_content() or "").strip()
        if text:
            return {"id": nit, "message": text}

    total = page.evaluate(PAGES_JS)
    text = page.evaluate(VIEWER_TEXT_JS)
    for pg in range(2, total + 1):
        nxt = page.locator(SEL_NEXT)
        if not nxt.count():
            break
        with page.expect_navigation(wait_until="domcontentloaded", timeout=60000):
            nxt.first.click()
        page.wait_for_timeout(2000)
        check_block(page, f" on page {pg} of {total}")
        text += "\n" + page.evaluate(VIEWER_TEXT_JS)
    return {"id": nit, "text": text}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("nits", nargs="+")
    ap.add_argument("--proxy")
    ap.add_argument("--user-data-dir")
    ap.add_argument("--interval", type=float, default=30)
    ap.add_argument("--light", action="store_true")
    args = ap.parse_args()

    from scrapling.fetchers import StealthySession

    opts = dict(headless=False, real_chrome=True, solve_cloudflare=True,
                timeout=90000, network_idle=False, retries=1)
    if args.proxy:
        opts["proxy"] = args.proxy
    if args.user_data_dir:
        opts["user_data_dir"] = args.user_data_dir
    if args.light:
        opts["disable_resources"] = True
        opts["extra_flags"] = ["--disable-features=site-per-process,IsolateOrigins",
                               "--disable-gpu", "--renderer-process-limit=2"]

    last = 0.0
    with StealthySession(**opts) as s:
        for raw in args.nits:
            nit = raw if "-" in raw else raw[:-1] + "-" + raw[-1]
            wait = last + args.interval - time.time()
            if wait > 0:
                time.sleep(wait)
            last = time.time()
            box = {}

            def action(page, nit=nit, box=box):
                # Scrapling swallows exceptions from page_action, keep them here
                try:
                    box["r"] = query(page, nit)
                except Blocked as e:
                    box["r"] = {"id": nit, "error": str(e), "kind": str(e).split(" ")[0]}
                except Exception as e:
                    box["r"] = {"id": nit, "error": f"{type(e).__name__}: {e}"}

            t0 = time.time()
            try:
                s.fetch(URL, page_action=action)
            except Exception as e:
                box.setdefault("r", {"id": nit, "error": f"fetch {type(e).__name__}: {e}"})
            r = box.get("r") or {"id": nit, "error": "page_action did not run"}
            r["scrapedAt"] = datetime.now(timezone.utc).isoformat()
            print(json.dumps(r, ensure_ascii=False), flush=True)
            state = "error" if "error" in r else "ok"
            print(f"##T {nit} {state} {time.time() - t0:.0f}s", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
