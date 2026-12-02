#!/usr/bin/env python3
"""
Export the NITs to query, one per line, deduplicated.

The list is the GT suppliers that Sociedad.info indexes: those with an award
(has_awards) or that represent a company (their id appears in representatives.id
of another supplier). Same rule as abrimos-web-apps/apps/sociedad/lib/person-indexing.js
and sitemap-hooks.js, without the person filter: companies with awards count too.
The NIT is the `identifier` field, the `id` is a slug.

    OPENSEARCH_URI=$SOCIEDAD_ELASTIC_URI python3 scripts/export_nits.py > nits.txt

It does not scan the 8.4 million GT suppliers: it asks for the ones with awards
and looks up the representatives by id in batches. Every request is retried.

Options:
    --index PATTERN  default sociedad_suppliers_*
    --count          only print the counts, no list
    --insecure       skip TLS verification (self-signed cluster)
Progress and counts go to stderr.
"""

import argparse, base64, json, os, ssl, sys, time, urllib.error, urllib.parse, urllib.request

BATCH = 10000


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--index", default="sociedad_suppliers_*")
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
    index = urllib.parse.quote(args.index, safe="*,")

    def log(msg):
        print(msg, file=sys.stderr, flush=True)

    def search(body, tries=4):
        for attempt in range(1, tries + 1):
            try:
                req = urllib.request.Request(f"{host}/{index}/_search", json.dumps(body).encode(), headers, method="POST")
                with urllib.request.urlopen(req, context=ctx, timeout=300) as r:
                    return json.load(r)
            except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
                if attempt == tries:
                    raise
                log(f"request failed ({e}), retry {attempt}/{tries - 1}")
                time.sleep(10 * attempt)

    seen = set()
    stats = {"awards": 0, "represents": 0, "no_identifier": 0}

    def emit(source):
        nit = str(source.get("identifier") or "").strip().upper()
        if not nit:
            stats["no_identifier"] += 1
            return
        if nit not in seen:
            seen.add(nit)
            if not args.count:
                sys.stdout.write(nit + "\n")

    gt = {"term": {"country.keyword": "GT"}}

    # 1. Every id that appears as a representative (composite aggregation, as sitemap-hooks.js)
    reps, after = set(), None
    while True:
        composite = {"size": BATCH, "sources": [{"id": {"terms": {"field": "representatives.id.keyword"}}}]}
        if after:
            composite["after"] = after
        agg = search({"size": 0, "aggs": {"reps": {"composite": composite}}})["aggregations"]["reps"]
        reps.update(b["key"]["id"] for b in agg["buckets"])
        if not agg.get("after_key") or not agg["buckets"]:
            break
        after = agg["after_key"]
    log(f"representative ids: {len(reps)}")

    # 2. GT suppliers with awards, paged with search_after on the id
    after = None
    while True:
        body = {"size": BATCH, "query": {"bool": {"filter": [gt, {"term": {"has_awards": True}}]}},
                "_source": ["id", "identifier"], "sort": [{"id.keyword": "asc"}]}
        if after:
            body["search_after"] = after
        hits = search(body)["hits"]["hits"]
        if not hits:
            break
        for h in hits:
            stats["awards"] += 1
            emit(h["_source"])
        after = hits[-1]["sort"]
        sys.stdout.flush()
        log(f"with awards: {stats['awards']}, NITs: {len(seen)}")

    # 3. GT suppliers that represent a company, looked up by id in batches
    # Half a batch of ids per request, so an id with docs in several indexes fits in BATCH hits
    rep_list, step = sorted(reps), BATCH // 2
    for i in range(0, len(rep_list), step):
        chunk = rep_list[i:i + step]
        body = {"size": BATCH, "query": {"bool": {"filter": [gt, {"terms": {"id.keyword": chunk}}]}},
                "_source": ["id", "identifier"]}
        for h in search(body)["hits"]["hits"]:
            stats["represents"] += 1
            emit(h["_source"])
        sys.stdout.flush()
        log(f"representatives looked up: {min(i + step, len(rep_list))} / {len(rep_list)}, NITs: {len(seen)}")

    log(f"GT with awards: {stats['awards']}. GT that represent a company: {stats['represents']} "
        f"(overlap counted once). Without identifier: {stats['no_identifier']}. Unique NITs: {len(seen)}")
    if args.count:
        print(len(seen))


if __name__ == "__main__":
    main()
