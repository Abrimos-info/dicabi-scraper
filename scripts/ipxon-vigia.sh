#!/bin/bash
# Vigia de la corrida en el VPS de IPXON. Lo corre dicabi-vigia.timer cada 5 min, como root.
# - Anota una linea de estado en ~martin/carga/dicabi/estado.log (incluye la cache de Chrome, el disco
#   y las conexiones por los microsocks, dicabi/guatecompras)
# - Si la pausa de alguna IP llego a nivel 2 (20 min) y el intervalo es menor a 9 s, lo sube a 9 s
# - Reinicia los servicios dicabi@ que no esten activos
set -u
D=/home/martin/carga/dicabi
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
# intervalo vigente de cada IP (el adaptativo, si lo usa), en el orden de las IPs
ahora=$(for ip in $IPS; do x=$(cat "$D/soc-$ip.ndjson.interval" 2>/dev/null); echo "${x:-$interval}"; done | paste -sd/)
mem=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
# cache HTTP de Chrome por perfil (MB en disco) y uso del disco: Chrome la limita a
# ~800 MiB de entradas por perfil (desaloja desde 760), ver docs/2026-12-02-*.md
cache=$(for ip in $IPS; do du -sm "$D/chrome-$ip/Default/Cache" 2>/dev/null | cut -f1; done | paste -sd/)
disk=$(df --output=pcent / | tail -1 | tr -d ' ')
# conexiones que pasaron por los microsocks en los ultimos 5 min, hacia DICABI y hacia Guatecompras.
# Es trafico de otros usos de las mismas IPs (chocolate), no el de la descarga: la descarga sale con
# --source-ip y no pasa por los socks. Sirve para atribuir pausas nuevas.
socks_log=$(journalctl -q -u 'microsocks@*' --since "5 min ago" --no-pager 2>/dev/null)
socks="$(grep -c 'dicabienlinea' <<<"$socks_log" || true)/$(grep -c 'guatecompras' <<<"$socks_log" || true)"
active=$(systemctl is-active $(for ip in $IPS; do echo dicabi@$ip; done) | grep -c '^active')
actions=""
if [ "${maxlevel:-0}" -ge 2 ] && [ "${interval:-9}" -lt 9 ]; then
  sed -i 's/^INTERVAL=.*/INTERVAL=9/' $(for ip in $IPS; do echo "$D/servicio-$ip.env"; done)
  systemctl restart $(for ip in $IPS; do echo dicabi@$ip; done)
  actions="$actions intervalo ${interval}s->9s por pausa nivel $maxlevel;"
fi
# una IP apagada a proposito (touch $D/apagado-<ip>) no se relanza
off=$(for ip in $IPS; do [ -e "$D/apagado-$ip" ] && echo -n "$ip "; done)
for ip in $IPS; do
  [ -e "$D/apagado-$ip" ] && continue
  if ! systemctl is-active -q dicabi@$ip; then
    systemctl restart dicabi@$ip
    actions="$actions reinicio dicabi@$ip;"
  fi
done
echo "$now total=$total$rate intervalo=${interval}s ahora=${ahora} pausa=$paused servicios=$active/$N_IPS mem=${mem}MB cache=${cache}MB disco=${disk} socks=${socks}${off:+ apagadas=${off% }}${actions:+ ACCION:$actions}" >> "$LOG"
chown martin:martin "$LOG"; chmod 600 "$LOG"
