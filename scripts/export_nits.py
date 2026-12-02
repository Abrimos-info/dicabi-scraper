#!/usr/bin/env python3
"""
Export the NITs to query from OpenSearch, one per line, deduplicated.

Default: suppliers with at least one award in TeseoETL's guatecompras_proveedores
(adjudicado: true, 464,749 on 2026-11-25).

    OPENSEARCH_URI=https://user:pass@host:9200 python3 scripts/export_nits.py > nits.txt

Options:
    --index NAME     default guatecompras_proveedores
    --field NAME     source field with the NIT, default nit. If missing, the doc _id is used
    --query JSON     default {"term": {"adjudicado": true}}
    --count          only print how many docs match
    --insecure       skip TLS verification (self-signed cluster)
Progress goes to stderr.
"""

import argparse, base64, json, os, ssl, sys, urllib.parse, urllib.request


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--index", default="guatecompras_proveedores")
    ap.add_argument("--field", default="nit")
    ap.add_argument("--query", default='{"term": {"adjudicado": true}}')
    ap.add_argument("--count", action="store_true")
    ap.add_argument("--insecure", action="store_true")
    args = ap.parse_args()

    uri = os.environ.get("OPENSEARCH_URI")
    if not uri:
        sys.exit("OPENSEARCH_URI is not set")
    u = urllib.parse.urlparse(uri)
    host = f"{u.scheme}://{u.hostname}" + (f":{u.port}" if u.port else "")
    headers = {"Content-Type": "application/json"}
    if u.username:
        cred = f"{urllib.parse.unquote(u.username)}:{urllib.parse.unquote(u.password or '')}"
        headers["Authorization"] = "Basic " + base64.b64encode(cred.encode()).decode()
    ctx = ssl.create_default_context()
    if args.insecure:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE

    def call(path, body, method="POST"):
        req = urllib.request.Request(host + path, json.dumps(body).encode(), headers, method=method)
        with urllib.request.urlopen(req, context=ctx, timeout=300) as r:
            return json.load(r)

    query = json.loads(args.query)
    if args.count:
        print(call(f"/{args.index}/_count", {"query": query})["count"])
        return

    res = call(f"/{args.index}/_search?scroll=5m", {"size": 10000, "query": query, "_source": [args.field]})
    seen, total, missing = set(), res["hits"]["total"], 0
    total = total["value"] if isinstance(total, dict) else total
    while res["hits"]["hits"]:
        for h in res["hits"]["hits"]:
            nit = (h.get("_source") or {}).get(args.field)
            if nit is None:
                missing += 1
                nit = h["_id"]
            nit = str(nit).strip().upper()
            if nit and nit not in seen:
                seen.add(nit)
                sys.stdout.write(nit + "\n")
        print(f"{len(seen)} / {total}", file=sys.stderr)
        res = call("/_search/scroll", {"scroll": "5m", "scroll_id": res["_scroll_id"]})
    call("/_search/scroll", {"scroll_id": res["_scroll_id"]}, method="DELETE")
    if missing:
        print(f"warning: {missing} docs without '{args.field}', used _id", file=sys.stderr)
    print(f"done: {len(seen)} unique NITs", file=sys.stderr)


if __name__ == "__main__":
    main()
