# DICABI Scraper

CLI tool to extract property registration data from Guatemala's [DICABI](https://dicabienlinea.minfin.gob.gt/dicabi_enlinea/ConsultaEdoMat.aspx) website (Dirección de Catastro y Avalúo de Bienes Inmuebles).

Given a NIT (Número de Identificación Tributaria), it returns structured JSON with property details including addresses, valuations, registry data, and co-owners.

## Requirements

- Node.js 18+
- A display server (the browser must run in non-headless mode)

## Installation

```bash
npm install
```

## Usage

```bash
node scraper.js <NIT>
```

The NIT can be provided with or without the dash before the check digit:

```bash
node scraper.js 6603025-0    # with dash
node scraper.js 66030250     # without dash (auto-normalized)
node scraper.js 693921K      # K check digit
```

Output is JSON written to stdout. Errors and status messages go to stderr.

### Example output

Output is NDJSON (one JSON object per line):

```
{"id":"1234567-8","idType":"NIT","name":"GARCIA LOPEZ , JUAN CARLOS","dpi":"2581 47936 0201","matriculas":[{"id":"01S400203","properties":[{"direccion":"LOTE 3, 12 AVE Y (GUATEMALA / GUATEMALA)","fechaDeclaracion":"09/07/2012","extensionMts2":317.15,"fechaOperacion":"01/09/2012","finca":"2847","folio":56,"libro":71249,"valorFincaQuetzales":80000,"procedencia":"01S035111","valorTerreno":0,"valorConstruccion":0,"areaConstruccionMts2":0,"valorCultivos":0}]}],"totalExtensionMts2":981.45,"totalValueQuetzales":475000}
```

Pipe through `jq` for readable output:

```bash
node scraper.js 1234567-8 | jq .
```

### Output fields

| Field | Description |
|---|---|
| `id` | The queried NIT |
| `name` | Name associated with the queried NIT |
| `dpi` | DPI (Documento Personal de Identificación), if available |
| `note` | Present when the queried NIT is a co-owner, not the registered owner |
| `matriculas` | Array of matricula fiscal records |
| `matriculas[].id` | Matricula fiscal ID (e.g. `01R585038`) |
| `matriculas[].registeredOwner` | Present when the property owner differs from the queried NIT |
| `matriculas[].properties` | Array of properties under this matricula |
| `matriculas[].coOwners` | Array of co-owners, if any |
| `totalExtensionMts2` | Total area across all properties (square meters) |
| `totalValueQuetzales` | Total assessed value across all properties (Quetzales) |

### NIT validation

The tool validates NITs using Guatemala's Modulo 11 algorithm before querying the website. Invalid NITs are rejected immediately:

```
$ node scraper.js 1234567-0
Error: Invalid NIT "1234567-0" (check digit does not match).
```

## Batch mode

`batch.js` queries a list of NITs with one browser that stays open between queries, so the Cloudflare cookie is reused. Run one process per outgoing IP, each with its own shard of the list:

```bash
X='xvfb-run -a -s "-screen 0 1366x900x24"'
eval $X node batch.js --input nits.txt --output data/out-18.ndjson --shard 0/3 --source-ip 170.80.111.18 --user-data-dir data/chrome-18
eval $X node batch.js --input nits.txt --output data/out-20.ndjson --shard 1/3 --source-ip 170.80.111.20 --user-data-dir data/chrome-20
eval $X node batch.js --input nits.txt --output data/out-21.ndjson --shard 2/3 --source-ip 170.80.111.21 --user-data-dir data/chrome-21
```

Chrome cannot choose its source address, so `--source-ip` starts a small HTTP proxy inside the process (`lib/source-proxy.js`, on 127.0.0.1 with a random port) that opens every connection from that IP. The IP has to be assigned to the server. `--proxy <url>` is the alternative when the proxy lives outside.

The NIT list comes from the Sociedad.info OpenSearch: `OPENSEARCH_URI=$SOCIEDAD_ELASTIC_URI python3 scripts/export_nits.py > nits.txt` exports the GT suppliers that Sociedad indexes, those with an award (`has_awards`) or that represent a company (`representatives.id`), with the NIT from `identifier`.

- **Input:** one NIT per line, with or without dash. The list is normalized, validated and deduplicated before sharding, so a NIT never lands in two shards. Keep the input file unchanged during a run, because shards are assigned by position.
- **Pace:** `--interval 30` (default) is the minimum time between query starts. In the November 2026 test that gave about 5,000 queries per day across three IPs.
- **Output:** NDJSON in the same format as `scraper.js`, plus `scrapedAt`. Each line is flushed to disk before the next query.
- **Resume:** on restart, NITs already in the output file are skipped.
- **Other runs:** `--done <file>` (repeatable) also skips the ids found in other NDJSON files, e.g. other shards' outputs after changing the shard count, or earlier test runs.
- **Errors** go to `<output>.errors.ndjson`. Timeouts and site errors are retried (`--retries`, default 3), then logged and skipped for this run. A restart tries them again. A Cloudflare challenge or block keeps the same NIT and waits 5 min, doubling up to `--max-backoff` (default 1 h). A geo block stops the process with exit code 3, since that IP cannot reach DICABI.
- **Outgoing IP:** `--proxy <url>` sets Chrome's `--proxy-server`. Without it, Chrome uses the system's route.
- **Mode:** `--mode navigate` (default) fills and submits the form in the tab, as `scraper.js`. `--mode fetch` loads the search page once and sends each NIT as `fetch()` POSTs from inside it: 1 to 4 s per NIT and no report rendering, but its requests do not look like navigations to Cloudflare. Under test since 2026-12-01, see `docs/`.
- **Pause after a challenge:** `--pause-file <file>`. Shared if several processes use the same file, per IP if each has its own. The IPXON server uses one per IP (`pausa-<ip>.json`) since 2026-12-04. With a shared file, a Cloudflare challenge on any of them pauses all for 5 min, then they reload. If it comes back within 10 min of a pause, the pause doubles (up to `--max-backoff`). A success resets it.
- **Adaptive interval:** `--adaptive-steps 14,20,30` (with `--pause-file`) lets an IP that keeps being challenged move to slower intervals instead of sitting out long pauses. Each challenge moves it one step up and the pause stays at 5 min, and only at the slowest step does the pause escalate. After `--adaptive-streak` (default 40) ok queries in a row it goes back one step. The current interval is saved in `<output>.interval` and survives restarts. On the IPXON server it is set per IP with `ADAPTIVE=14,20,30` in `servicio-<ip>.env`.
- **Overload protection** (1 vCPU, several Chrome): `--challenge-deadline 90` closes the tab of a Cloudflare challenge that takes more than 90 s (it solves in about 20 s, but on a choked machine it took 250 to 500 s and held CPU the other browsers needed). `--restart-after 3` relaunches Chrome after 3 failures in a row that look like a sick browser (no new tab, navigation timeouts), keeping the profile and cookies. `--max-chrome-mb 800` relaunches it between queries when its processes use more than that (PSS, checked every 30 queries, off by default). Puppeteer's `protocolTimeout` is 60 s instead of 180. On the IPXON server the service also runs with `Nice=10`, and `scripts/ipxon-vigia.sh` has a load brake: if the 1-minute load average is above 6 on two checks in a row (10 min) it stops the last IPs (never fewer than 3 running) and starts them again one at a time when the 5-minute load stays below 2.5 for three checks. An IP with an `apagado-<ip>` file is never restarted by the watchdog.
- **Site failures:** a maintenance page, an ASP.NET error page or a 5xx (as Cloudflare's 520) is the site failing, not a block. Its wait doubles from 5 min up to `--site-backoff` (default 600 s), while Cloudflare challenges and blocks go up to `--max-backoff`.
- **Empty reports:** when DICABI answers with the Crystal Reports parameter prompt instead of the report (no name, matriculas or message), the HTML goes to `--dump-dir` (default `<output>.vacios/`) and the NIT stays pending. See `docs/2026-12-02-corrida-fetch-pausa-y-vacios.md`.
- **On the IPXON server:** one systemd instance per IP, `dicabi@18`, `dicabi@20`, `dicabi@21` (`deploy/dicabi@.service`, runs `scripts/ipxon-correr.sh`). Shard, mode and interval in `~/carga/dicabi/servicio-<ip>.env`, then `sudo systemctl restart dicabi@<ip>`. It restarts on failure and on boot. `scripts/ipxon-lanzar.sh` was the manual launcher before the service.
- **Adding IPs on the IPXON server:** `scripts/ipxon-agregar-ip.sh [--dry-run] IP [IP ...]` (last octet or full address). It adds each IP to the interface and to netplan (with a backup), checks that it leaves by that IP, that Cloudflare places it in GT and that DICABI loads the search form (`scripts/check_ip.js`), then creates its `servicio-<n>.env`, re-deals the list (`SHARD k/N`) and restarts the services. Nothing is repeated, because every service skips what the others already did. The watchdog and the runner take the IP list from the `servicio-<n>.env` files.
- **Chrome flags:** `--chrome-arg=<flag>` (repeatable). On a 2 GB server use `--chrome-arg=--disable-features=site-per-process,IsolateOrigins --chrome-arg=--disable-gpu`, see `docs/2026-12-01-memoria-tres-chrome.md`.
- **Profile:** `--user-data-dir` keeps the Cloudflare cookie when the process restarts. The November test did not use it, the browser only lived for the run.

The output contains real names and DPI numbers. Keep it on the server, outside git (`data/` and `*.ndjson` are ignored). Output files are created with mode 600.

## How it works

The DICABI website uses ASP.NET WebForms with an embedded Crystal Reports viewer. Standard HTTP requests are blocked by a WAF (Cloudflare), so the scraper uses a real browser via Puppeteer with a stealth plugin to bypass bot detection.

The browser **must run in non-headless mode** — headless mode is blocked by the WAF.

The report text is extracted from the Crystal Reports viewer's rendered output and parsed line-by-line using positional pattern matching. Multi-page reports are navigated automatically.

## Rate limiting

The website will rate-limit requests after too many in a short period. The scraper detects Cloudflare block pages and returns a clear error message with the Ray ID. If you get rate-limited, wait a few hours before retrying.

## License

ISC
