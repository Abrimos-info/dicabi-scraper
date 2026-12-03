#!/bin/bash
# Vigia de la corrida en el VPS de IPXON. Lo corre dicabi-vigia.timer cada 5 min, como root.
# - Anota una linea de estado en ~martin/carga/dicabi/estado.log
# - Si la pausa compartida llego a nivel 2 (20 min) y el intervalo es menor a 9 s, lo sube a 9 s
# - Reinicia los servicios dicabi@ que no esten activos
set -u
D=/home/martin/carga/dicabi
LOG=$D/estado.log
IPS="18 20 21"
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
level=$(python3 -c "import json; print(json.load(open('$D/pausa.json')).get('level', 0))" 2>/dev/null || echo 0)
until_ms=$(python3 -c "import json; print(json.load(open('$D/pausa.json')).get('until', 0))" 2>/dev/null || echo 0)
paused=no; [ "$until_ms" -gt "$(date +%s%3N)" ] && paused="si,nivel$level"
interval=$(grep -h '^INTERVAL=' "$D/servicio-18.env" | cut -d= -f2)
mem=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
active=$(systemctl is-active $(for ip in $IPS; do echo dicabi@$ip; done) | grep -c '^active')
actions=""
if [ "$level" -ge 2 ] && [ "${interval:-9}" -lt 9 ]; then
  sed -i 's/^INTERVAL=.*/INTERVAL=9/' $(for ip in $IPS; do echo "$D/servicio-$ip.env"; done)
  systemctl restart $(for ip in $IPS; do echo dicabi@$ip; done)
  actions="$actions intervalo ${interval}s->9s por pausa nivel $level;"
fi
for ip in $IPS; do
  if ! systemctl is-active -q dicabi@$ip; then
    systemctl restart dicabi@$ip
    actions="$actions reinicio dicabi@$ip;"
  fi
done
echo "$now total=$total$rate intervalo=${interval}s pausa=$paused servicios=$active/3 mem=${mem}MB${actions:+ ACCION:$actions}" >> "$LOG"
chown martin:martin "$LOG"; chmod 600 "$LOG"
