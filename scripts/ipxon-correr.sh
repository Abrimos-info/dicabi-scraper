#!/bin/bash
# Corre batch.js en primer plano para una IP del VPS de IPXON. Lo usa el
# servicio dicabi@<ip> de systemd (deploy/dicabi@.service).
#   ipxon-correr.sh IP    con SHARD (ej. 0/3), MODE (fetch) e INTERVAL (15) en el entorno
set -u
ip=$1
D="${DICABI_DIR:-$HOME/carga/dicabi}"
shard=${SHARD:?falta SHARD, por ejemplo 0/3}
mode=${MODE:-fetch}
interval=${INTERVAL:-15}
out="$D/soc-$ip.ndjson"
# lo hecho por cualquier IP cuenta como hecho, aunque cambie el reparto de shards
done_args=(--done "$D/hechos.ndjson")
for f in "$D"/soc-*.ndjson; do [ "$f" != "$out" ] && [ -f "$f" ] && done_args+=(--done "$f"); done
cd "$(dirname "$0")/.." || exit 1
exec xvfb-run -a -s "-screen 0 1366x900x24" node batch.js \
  --input "$D/nits-sociedad.txt" --output "$out" --shard "$shard" \
  --source-ip "170.80.111.$ip" --user-data-dir "$D/chrome-$ip" "${done_args[@]}" \
  --pause-file "$D/pausa.json" --mode "$mode" --interval "$interval" \
  --chrome-arg=--disable-features=site-per-process,IsolateOrigins --chrome-arg=--disable-gpu \
  >> "$D/soc-log-$ip.txt" 2>&1
