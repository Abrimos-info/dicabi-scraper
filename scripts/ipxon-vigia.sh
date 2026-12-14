#!/bin/bash
# Vigia de la corrida en el VPS de IPXON. Lo corre dicabi-vigia.timer cada 5 min, como root.
# - Anota una linea de estado en ~martin/carga/dicabi/estado.log (incluye la cache de Chrome, el disco
#   y las conexiones por los microsocks, dicabi/guatecompras)
# - Si la pausa de alguna IP llego a nivel 2 (20 min) y el intervalo es menor a 9 s, lo sube a 9 s
# - Reinicia los servicios dicabi@ que no esten activos
# - Freno por carga: si el VPS se ahoga (1 solo vCPU), apaga las ultimas IPs y las reactiva de a una
#   cuando se calma. Una IP con el archivo apagado-<ip> no se relanza ni se reactiva sola.
set -u
D="${DICABI_DIR:-/home/martin/carga/dicabi}"
SC="${SYSTEMCTL:-systemctl}"
LOADAVG="${LOADAVG_FILE:-/proc/loadavg}"
LOG=$D/estado.log
# las IPs de la corrida son las que tienen servicio-<n>.env (ipxon-agregar-ip.sh crea el de cada una)
IPS=$(ls "$D"/servicio-*.env 2>/dev/null | sed -E 's/.*servicio-([0-9]+)\.env/\1/' | sort -n | tr '\n' ' ')
N_IPS=$(wc -w <<<"$IPS")
now=$(date -u +%Y-%m-%dT%H:%M)
total=0
for ip in $IPS; do total=$((total + $(wc -l < "$D/soc-$ip.ndjson" 2>/dev/null || echo 0))); done
prev=$(tail -1 "$LOG" 2>/dev/null | grep -o 'total=[0-9]*' | cut -d= -f2)
prev_t=$(tail -1 "$LOG" 2>/dev/null | cut -c1-16)
rate=""
if [ -n "$prev" ] && [ -n "$prev_t" ]; then
  secs=$(( $(date -u +%s) - $(date -u -d "$prev_t" +%s) ))
  [ "$secs" -gt 0 ] && rate=" ritmo=$(( (total - prev) * 3600 / secs ))/h"
fi
# pausa por IP: pausa-<ip>.json. "paused" lista las IPs en pausa con su nivel
read -r paused maxlevel < <(python3 - "$D" $IPS <<'PY'
import json, sys, time
d, ips = sys.argv[1], sys.argv[2:]
out, top = [], 0
for ip in ips:
    try:
        p = json.load(open(f"{d}/pausa-{ip}.json"))
    except Exception:
        continue
    lvl = p.get("level", 0) or 0
    if p.get("until", 0) > time.time() * 1000:
        out.append(f"{ip}:n{lvl}")
        top = max(top, lvl)
print(",".join(out) or "no", top)
PY
)
interval=$(grep -h '^INTERVAL=' "$D/servicio-${IPS%% *}.env" | cut -d= -f2)
mode0=$(grep -h '^MODE=' "$D/servicio-${IPS%% *}.env" | cut -d= -f2)
# intervalo vigente de cada IP (el adaptativo, si lo usa), en el orden de las IPs
ahora=$(for ip in $IPS; do x=$(cat "$D/soc-$ip.ndjson.interval" 2>/dev/null); echo "${x:-$interval}"; done | paste -sd/)
mem=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
# cache HTTP de Chrome por perfil (MB en disco) y uso del disco: Chrome la limita a
# ~800 MiB de entradas por perfil (desaloja desde 760), ver docs/2026-12-02-*.md
cache=$(for ip in $IPS; do du -sm "$D/chrome-$ip/Default/Cache" 2>/dev/null | cut -f1; done | paste -sd/)
disk=$(df --output=pcent / | tail -1 | tr -d ' ')
# Chrome compartido (dicabi-chrome.service, scripts/chrome_host.js): memoria PSS en MB de sus procesos.
# Si pasa de HOST_MAX_MB se reinicia (los dicabi@ con CHROME_URL se reconectan solos, y cada IP vuelve
# a pasar por el challenge de arranque porque su cookie vive en el contexto).
host_mb=""
if $SC is-active -q dicabi-chrome; then
  host_mb=$(for pid in $(ps -eo pid=,cgroup= | awk '/dicabi-chrome/{print $1}'); do awk '/^Pss:/{s+=$2} END{print s+0}' /proc/$pid/smaps_rollup 2>/dev/null; done | awk '{s+=$1} END{print int(s/1024)}')
fi
# conexiones que pasaron por los microsocks en los ultimos 5 min, hacia DICABI y hacia Guatecompras.
# Es trafico de otros usos de las mismas IPs (chocolate), no el de la descarga: la descarga sale con
# --source-ip y no pasa por los socks. Sirve para atribuir pausas nuevas.
socks_log=$(journalctl -q -u 'microsocks@*' --since "5 min ago" --no-pager 2>/dev/null)
socks="$(grep -c 'dicabienlinea' <<<"$socks_log" || true)/$(grep -c 'guatecompras' <<<"$socks_log" || true)"
active=$($SC is-active $(for ip in $IPS; do echo dicabi@$ip; done) | grep -c '^active')
actions=""
HOST_MAX_MB="${HOST_MAX_MB:-1400}"
if [ -n "$host_mb" ] && [ "$host_mb" -gt "$HOST_MAX_MB" ]; then
  $SC restart dicabi-chrome
  actions="$actions reinicio dicabi-chrome por memoria (${host_mb} MB > ${HOST_MAX_MB});"
fi
# (no aplica al modo curl: ahi el intervalo de 5 s es decision de Martin, y las pausas escalan solas)
if [ "${maxlevel:-0}" -ge 2 ] && [ "${interval:-9}" -lt 9 ] && [ "${mode0:-}" != curl ]; then
  sed -i 's/^INTERVAL=.*/INTERVAL=9/' $(for ip in $IPS; do echo "$D/servicio-$ip.env"; done)
  $SC restart $(for ip in $IPS; do [ -e "$D/apagado-$ip" ] || echo dicabi@$ip; done)
  actions="$actions intervalo ${interval}s->9s por pausa nivel $maxlevel;"
fi
# Freno por carga. El 10/12 una tanda de challenges dejo 5 Chrome en 1 vCPU: carga 8, swap a 7000
# paginas por segundo y 0 consultas por hora durante 15 min. Si la carga de 1 min pasa de CARGA_ALTA en
# dos revisiones seguidas (10 min), se apagan hasta APAGAR_N IPs, las ultimas, sin bajar de MIN_ACTIVAS.
# Se reactiva una por vez (la ultima apagada) cuando la carga de 5 min queda bajo CARGA_BAJA en tres
# revisiones seguidas (15 min). Solo reactiva las que apago el freno, anotadas en freno-ips.
CARGA_ALTA="${CARGA_ALTA:-6.0}"; CARGA_BAJA="${CARGA_BAJA:-2.5}"; MIN_ACTIVAS="${MIN_ACTIVAS:-3}"; APAGAR_N="${APAGAR_N:-2}"
read -r load1 load5 _ < "$LOADAVG"
cnt_alta=$(cat "$D/freno-alta" 2>/dev/null || echo 0)
cnt_baja=$(cat "$D/freno-baja" 2>/dev/null || echo 0)
if awk -v l="$load1" -v t="$CARGA_ALTA" 'BEGIN{exit !(l > t)}'; then cnt_alta=$((cnt_alta + 1)); else cnt_alta=0; fi
if awk -v l="$load5" -v t="$CARGA_BAJA" 'BEGIN{exit !(l < t)}'; then cnt_baja=$((cnt_baja + 1)); else cnt_baja=0; fi
shed_list="$D/freno-ips"
if [ "$cnt_alta" -ge 2 ]; then
  running=()
  for ip in $IPS; do [ -e "$D/apagado-$ip" ] || running+=("$ip"); done
  n_run=${#running[@]}
  k=0
  for (( i = n_run - 1; i >= 0 && k < APAGAR_N && n_run - k > MIN_ACTIVAS; i-- )); do
    ip="${running[$i]}"
    touch "$D/apagado-$ip"
    echo "$ip" >> "$shed_list"
    $SC stop "dicabi@$ip" &
    k=$((k + 1))
    actions="$actions freno: apago dicabi@$ip por carga $load1;"
  done
  wait
  cnt_alta=0
elif [ "$cnt_baja" -ge 3 ] && [ -s "$shed_list" ]; then
  ip=$(tail -1 "$shed_list")
  sed -i '$d' "$shed_list"
  rm -f "$D/apagado-$ip"
  $SC start "dicabi@$ip"
  actions="$actions freno: reactivo dicabi@$ip (carga 5 min $load5);"
  cnt_baja=0
fi
echo "$cnt_alta" > "$D/freno-alta"
echo "$cnt_baja" > "$D/freno-baja"
# una IP apagada a proposito (touch $D/apagado-<ip>) no se relanza
off=$(for ip in $IPS; do [ -e "$D/apagado-$ip" ] && echo -n "$ip "; done)
for ip in $IPS; do
  [ -e "$D/apagado-$ip" ] && continue
  if ! $SC is-active -q dicabi@$ip; then
    $SC restart dicabi@$ip
    actions="$actions reinicio dicabi@$ip;"
  fi
done
echo "$now total=$total$rate intervalo=${interval}s ahora=${ahora} pausa=$paused servicios=$active/$N_IPS mem=${mem}MB cache=${cache}MB disco=${disk}${host_mb:+ host=${host_mb}MB} socks=${socks}${off:+ apagadas=${off% }}${actions:+ ACCION:$actions}" >> "$LOG"
chown martin:martin "$LOG" 2>/dev/null || true; chmod 600 "$LOG"
