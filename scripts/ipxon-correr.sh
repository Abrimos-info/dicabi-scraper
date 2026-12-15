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
# Pruebas del 14/12 (todas opcionales, en servicio-<ip>.env):
#   CHROME_URL=http://127.0.0.1:9222   usa el Chrome compartido de dicabi-chrome.service (scripts/chrome_host.js)
#   BLOCK_RESOURCES=1                  aborta imagenes, fuentes y media en la pestana
#   EXTRA_CHROME_ARGS="--flag1 --flag2" banderas de Chrome extra
browser_args=(--user-data-dir "$D/chrome-$ip")
max_mb=${MAX_CHROME_MB:-800}
if [ -n "${CHROME_URL:-}" ] && [ "$mode" != curl ]; then
  browser_args=(--browser-url "$CHROME_URL")
  max_mb=0
  for _ in $(seq 1 60); do curl -fsS -m 3 "$CHROME_URL/json/version" >/dev/null 2>&1 && break; sleep 2; done
fi
[ -n "${BLOCK_RESOURCES:-}" ] && browser_args+=(--block-resources)
# MODE=curl: sin navegador por consulta (scripts/curl_fetcher.py). Chrome solo saca la cookie de Cloudflare
curl_args=()
if [ "$mode" = curl ] || [ "$mode" = coprop ]; then
  curl_args=(--cookies-file "$D/cookies-$ip.json" --curl-python "${CURL_PYTHON:-$HOME/dicabi-venv/bin/python}")
fi
extra_chrome=()
for a in ${EXTRA_CHROME_ARGS:-}; do extra_chrome+=("--chrome-arg=$a"); done
# Servicio de copropietarios (scripts/coprop_lista.py). En cada ciclo arma la lista (copropiedad conocida,
# despues lo de rehacer, sin lo que ya salio con informe de sesion nueva) y corre CICLO consultas. Su salida
# es soc-<ip>.ndjson, asi la descarga principal salta lo que hizo.
# Varias IPs pueden hacerlo a la vez: cada una anota que sigue viva (coprop-vivo-<ip>, cada 10 min) y la
# lista se reparte por hash del NIT entre las que estan vivas, asi no consultan lo mismo.
# MODE=coprop arranca asi. MODE=curl pasa a esto cuando termina su parte de la descarga principal
# (batch.js sale con codigo 10), salvo AUTO_COPROP=0 en servicio-<ip>.env.
coprop_loop() {
  trap 'exit 0' INT TERM
  local lista="$D/coprop-entrada-$ip.txt" marcador="$D/coprop-vivo-$ip" beat
  (while true; do touch "$marcador"; sleep 600; done) &
  beat=$!
  trap 'kill $beat 2>/dev/null; exit 0' INT TERM EXIT
  echo "$(date -u +%FT%TZ) copropietarios: esta IP trabaja en la cola" >> "$D/soc-log-$ip.txt"
  while true; do
    touch "$marcador"
    nice python3 scripts/coprop_lista.py "$D" "$lista" --ip "$ip" 2>> "$D/soc-log-$ip.txt"
    if [ ! -s "$lista" ]; then echo "$(date -u +%FT%TZ) coprop: lista vacia, espero 30 min" >> "$D/soc-log-$ip.txt"; sleep 1800 & wait $!; continue; fi
    xvfb-run -a -s "-screen 0 1366x900x24" node batch.js \
      --input "$lista" --output "$out" --source-ip "${SOURCE_IP:-170.80.111.$ip}" "${browser_args[@]}" \
      --pause-file "$D/pausa-$ip.json" --mode "${COPROP_MODE:-curl}" --interval "$interval" --limit "${CICLO:-200}" "${curl_args[@]}" \
      --challenge-deadline "${CHALLENGE_DEADLINE:-90}" --max-chrome-mb "$max_mb" \
      --chrome-arg=--disable-features=site-per-process,IsolateOrigins --chrome-arg=--disable-gpu "${extra_chrome[@]}" \
      >> "$D/soc-log-$ip.txt" 2>&1 &
    wait $!
    sleep 30 & wait $!
  done
}
[ "$mode" = coprop ] && coprop_loop

main_cmd=(xvfb-run -a -s "-screen 0 1366x900x24" node batch.js
  --input "$input" --output "$out" --shard "$shard"
  --source-ip "${SOURCE_IP:-170.80.111.$ip}" "${browser_args[@]}" "${done_args[@]}"
  --pause-file "$D/pausa-$ip.json" --mode "$mode" --interval "$interval" "${adaptive_args[@]}" "${curl_args[@]}"
  --challenge-deadline "${CHALLENGE_DEADLINE:-90}" --max-chrome-mb "$max_mb"
  --chrome-arg=--disable-features=site-per-process,IsolateOrigins --chrome-arg=--disable-gpu "${extra_chrome[@]}")
if [ "$mode" = curl ] && [ "${AUTO_COPROP:-1}" = 1 ]; then
  trap 'exit 0' INT TERM
  "${main_cmd[@]}" >> "$D/soc-log-$ip.txt" 2>&1 &
  wait $!
  code=$?
  # 10 = termino su parte de la lista (no lo paro el servicio ni un error)
  [ "$code" = 10 ] && coprop_loop
  exit "$code"
fi
exec "${main_cmd[@]}" >> "$D/soc-log-$ip.txt" 2>&1
