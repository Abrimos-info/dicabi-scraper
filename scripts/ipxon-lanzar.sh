#!/bin/bash
# lanzar.sh IP SHARD MODO [INTERVALO]  ej: lanzar.sh 18 0/3 fetch 15
# Lanza batch.js sobre la lista de Sociedad con la IP 170.80.111.IP, en segundo
# plano y sin depender de la sesion. Antes frena la corrida anterior de esa IP.
set -u
ip=$1; shard=$2; mode=$3; interval=${4:-15}
D="$HOME/carga/dicabi"
out="$D/soc-$ip.ndjson"
# frenar la corrida anterior de esta IP (por el archivo de salida, sin pgrep -f)
for p in $(pgrep -x node); do
  if tr '\0' ' ' < /proc/$p/cmdline 2>/dev/null | grep -q -- "--output $out "; then
    kill -INT "$p"
    for i in $(seq 1 12); do kill -0 "$p" 2>/dev/null || break; sleep 5; done
    kill -0 "$p" 2>/dev/null && kill "$p"
  fi
done
for p in $(pgrep -x chrome); do
  tr '\0' ' ' < /proc/$p/cmdline 2>/dev/null | grep -q "user-data-dir=$D/chrome-$ip " && kill "$p" 2>/dev/null
done
sleep 2
cd "$HOME/dicabi-scraper" || exit 1
# lo hecho por cualquier IP cuenta como hecho, aunque cambie el reparto de shards
done_args=(--done "$D/hechos.ndjson")
for f in "$D"/soc-*.ndjson; do [ "$f" != "$out" ] && [ -f "$f" ] && done_args+=(--done "$f"); done
setsid nohup timeout 24h xvfb-run -a -s "-screen 0 1366x900x24" node batch.js \
  --input "$D/nits-sociedad.txt" --output "$out" --shard "$shard" \
  --source-ip "170.80.111.$ip" --user-data-dir "$D/chrome-$ip" "${done_args[@]}" --pause-file "$D/pausa.json" \
  --mode "$mode" --interval "$interval" \
  --chrome-arg=--disable-features=site-per-process,IsolateOrigins --chrome-arg=--disable-gpu \
  >> "$D/soc-log-$ip.txt" 2>&1 < /dev/null &
echo "lanzada ip$ip shard $shard modo $mode cada ${interval}s"
