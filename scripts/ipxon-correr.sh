#!/bin/bash
# Corre batch.js en primer plano para una IP del VPS de IPXON. Lo usa el
# servicio dicabi@<ip> de systemd (deploy/dicabi@.service).
# La pausa ante un challenge es por IP (pausa-<ip>.json): desde el 2026-12-04 una IP
# castigada ya no frena a las otras.
#   ipxon-correr.sh IP    con SHARD (ej. 0/3), MODE (fetch) e INTERVAL (15) en el entorno
# INPUT (opcional): lista de NITs, por defecto nits-sociedad.txt. Para priorizar una lista se
# arma un archivo con esa lista primero y la de Sociedad después: batch.js deduplica y saltea lo hecho.
set -u
ip=$1
D="${DICABI_DIR:-$HOME/carga/dicabi}"
shard=${SHARD:?falta SHARD, por ejemplo 0/3}
mode=${MODE:-fetch}
interval=${INTERVAL:-15}
input="${INPUT:-$D/nits-sociedad.txt}"
out="$D/soc-$ip.ndjson"
# lo hecho por cualquier IP cuenta como hecho, aunque cambie el reparto de shards
done_args=(--done "$D/hechos.ndjson")
for f in "$D"/soc-*.ndjson; do [ "$f" != "$out" ] && [ -f "$f" ] && done_args+=(--done "$f"); done
# intervalo adaptativo opcional por IP (ADAPTIVE=14,20,30 en servicio-<ip>.env): ver batch.js --adaptive-steps
adaptive_args=()
[ -n "${ADAPTIVE:-}" ] && adaptive_args=(--adaptive-steps "$ADAPTIVE" --adaptive-streak "${ADAPTIVE_STREAK:-40}")
cd "$(dirname "$0")/.." || exit 1
exec xvfb-run -a -s "-screen 0 1366x900x24" node batch.js \
  --input "$input" --output "$out" --shard "$shard" \
  --source-ip "${SOURCE_IP:-170.80.111.$ip}" --user-data-dir "$D/chrome-$ip" "${done_args[@]}" \
  --pause-file "$D/pausa-$ip.json" --mode "$mode" --interval "$interval" "${adaptive_args[@]}" \
  --challenge-deadline "${CHALLENGE_DEADLINE:-90}" --max-chrome-mb "${MAX_CHROME_MB:-800}" \
  --chrome-arg=--disable-features=site-per-process,IsolateOrigins --chrome-arg=--disable-gpu \
  >> "$D/soc-log-$ip.txt" 2>&1
