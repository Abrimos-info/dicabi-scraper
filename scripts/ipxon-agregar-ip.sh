#!/bin/bash
# Agrega una IPv4 adicional del VPS de IPXON a la corrida de DICABI.
#
#   ipxon-agregar-ip.sh [--dry-run] [--solo-verificar] [--sin-servicio] IP
#
#   IP                direccion completa (170.80.111.22) o ultimo octeto (22)
#   --dry-run         muestra lo que haria, sin cambiar nada
#   --solo-verificar  solo el paso 2 (la IP ya tiene que estar configurada)
#   --sin-servicio    pasos 1 y 2: deja la IP configurada y verificada, sin tocar la corrida
#
# 1. suma la IP a la interfaz y a netplan (copia de respaldo, sin netplan apply)
# 2. verifica: sale a internet por esa IP, Cloudflare la ubica en GT, DICABI carga el formulario
# 3. crea servicio-<n>.env y reparte la lista entre todas las IPs (SHARD k/N, en orden)
# 4. frena todos los servicios y los arranca de nuevo con su reparto nuevo
#
# Lo hecho por cualquier IP cuenta como hecho (cada servicio lee las salidas de todos),
# asi que cambiar el reparto no repite NITs. Una IP que se apaga a mano deja su parte de
# la lista sin avanzar: para retirarla hay que borrar su servicio-<n>.env y repartir de nuevo.
set -euo pipefail

D="${DICABI_DIR:-$HOME/carga/dicabi}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
IFACE="${IFACE:-ens18}"
NETPLAN="${NETPLAN:-/etc/netplan/01-netcfg.yaml}"
PREFIX=170.80.111
DRY=0
ONLY_VERIFY=0
NO_SERVICE=0
ARG=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --solo-verificar) ONLY_VERIFY=1 ;;
    --sin-servicio) NO_SERVICE=1 ;;
    -*) echo "opcion desconocida: $1" >&2; exit 2 ;;
    *) ARG="$1" ;;
  esac
  shift
done
[ -n "$ARG" ] || { echo "falta la IP. Uso: $0 [--dry-run] [--solo-verificar] [--sin-servicio] IP" >&2; exit 2; }

if [[ "$ARG" =~ ^[0-9]{1,3}$ ]]; then
  IP="$PREFIX.$ARG"
elif [[ "$ARG" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
  IP="$ARG"
else
  echo "IP no valida: $ARG" >&2; exit 2
fi
OCT="${IP##*.}"

say() { echo "$@"; }
run() { if [ "$DRY" = 1 ]; then echo "  [dry-run] $*"; else "$@"; fi; }

# IP de salida de un servicio-<n>.env existente (SOURCE_IP, o el rango por defecto)
env_ip() {
  local f="$D/servicio-$1.env" v
  v=$(sed -n 's/^SOURCE_IP=//p' "$f" 2>/dev/null | head -1)
  echo "${v:-$PREFIX.$1}"
}

# el numero de servicio es el ultimo octeto: no puede chocar con otra IP de otro rango
if [ -f "$D/servicio-$OCT.env" ] && [ "$(env_ip "$OCT")" != "$IP" ]; then
  echo "ya existe servicio-$OCT.env para $(env_ip "$OCT"), distinta de $IP. Hay que nombrarlas distinto." >&2
  exit 1
fi

step_network() {
  say "== 1. red: $IP en $IFACE y netplan"
  if ip -4 -o addr show dev "$IFACE" | grep -q " $IP/"; then
    say "  ya esta en la interfaz"
  else
    run sudo ip addr add "$IP/32" dev "$IFACE"
  fi
  if sudo cat "$NETPLAN" | grep -q -- "- $IP/32"; then
    say "  ya esta en $NETPLAN"
    return 0
  fi
  local tmp; tmp=$(mktemp)
  sudo cat "$NETPLAN" > "$tmp"
  python3 - "$tmp" "$IP" <<'PY'
import re, sys
path, ip = sys.argv[1], sys.argv[2]
lines = open(path).read().split("\n")
idx = [i for i, l in enumerate(lines) if re.match(r"\s*- \d+\.\d+\.\d+\.\d+/32\s*$", l)]
if not idx:
    sys.exit("no encontre direcciones /32 en netplan, no se que formato seguir")
indent = re.match(r"\s*", lines[idx[-1]]).group(0)
lines.insert(idx[-1] + 1, f"{indent}- {ip}/32")
open(path, "w").write("\n".join(lines))
PY
  if [ "$DRY" = 1 ]; then
    say "  [dry-run] cambio en netplan:"
    sudo cat "$NETPLAN" | diff - "$tmp" | sed 's/^/    /' || true
    rm -f "$tmp"
    return 0
  fi
  local backup="$NETPLAN.bak-$(date +%Y%m%d-%H%M)"
  sudo cp -p "$NETPLAN" "$backup"
  sudo cp "$tmp" "$NETPLAN"
  sudo chmod 600 "$NETPLAN"
  rm -f "$tmp"
  # solo validar: la IP ya esta puesta con "ip addr add", no hace falta netplan apply
  if ! sudo netplan generate; then
    say "  netplan rechazo el cambio, restauro $backup"
    sudo cp -p "$backup" "$NETPLAN"
    return 1
  fi
  say "  netplan actualizado (respaldo: $backup)"
}

step_verify() {
  say "== 2. verificar $IP"
  ip -4 -o addr show dev "$IFACE" | grep -q " $IP/" || { say "  FALLA: la IP no esta en $IFACE"; return 1; }
  local trace egress loc
  trace=$(curl -s --max-time 20 --interface "$IP" https://www.cloudflare.com/cdn-cgi/trace || true)
  egress=$(sed -n 's/^ip=//p' <<<"$trace")
  loc=$(sed -n 's/^loc=//p' <<<"$trace")
  say "  salida a internet: ip=${egress:-nada} loc=${loc:-nada}"
  [ "$egress" = "$IP" ] || { say "  FALLA: no sale a internet por $IP"; return 1; }
  [ "$loc" = "GT" ] || { say "  FALLA: Cloudflare la ubica en '$loc', no en GT. No la sumes a la corrida."; return 1; }
  say "  DICABI desde esa IP, con Chrome (unos 30 s)..."
  local out
  if out=$(cd "$REPO" && xvfb-run -a node scripts/check_ip.js "$IP" 2>/dev/null); then
    say "  $out"
  else
    say "  FALLA: $out"
    return 1
  fi
}

# IPs de la corrida: las que ya tienen servicio-<n>.env mas la nueva, en orden
all_octets() {
  { ls "$D"/servicio-*.env 2>/dev/null | sed -E 's/.*servicio-([0-9]+)\.env/\1/' || true; echo "$OCT"; } | sort -un
}

step_service() {
  say "== 3. reparto de la lista"
  local octets n i=0 first_env
  mapfile -t octets < <(all_octets)
  n=${#octets[@]}
  first_env=$(ls "$D"/servicio-*.env | head -1)
  for o in "${octets[@]}"; do say "  $o -> SHARD=$i/$n"; i=$((i + 1)); done
  if [ "$DRY" = 1 ]; then
    say "  [dry-run] crearia $D/servicio-$OCT.env con MODE e INTERVAL de $(basename "$first_env") y SOURCE_IP=$IP"
    say "== 4. servicios"
    say "  [dry-run] systemctl stop de ${n} servicios, y start de dicabi@${octets[*]// / dicabi@}"
    return 0
  fi
  if [ ! -f "$D/servicio-$OCT.env" ]; then
    { grep -E '^(MODE|INTERVAL)=' "$first_env"; echo "SHARD=0/1"; echo "SOURCE_IP=$IP"; } > "$D/servicio-$OCT.env"
    chmod 600 "$D/servicio-$OCT.env"
  fi
  i=0
  for o in "${octets[@]}"; do
    sed -i "s#^SHARD=.*#SHARD=$i/$n#" "$D/servicio-$o.env"
    i=$((i + 1))
  done
  say "== 4. servicios"
  local units=()
  for o in "${octets[@]}"; do units+=("dicabi@$o"); done
  sudo systemctl enable "dicabi@$OCT" > /dev/null 2>&1
  say "  memoria antes: $(free -m | awk '/Mem/{print $7}') MB disponibles, swap usado $(free -m | awk '/Swap/{print $3}') MB"
  sudo systemctl stop "${units[@]}" 2>/dev/null || true
  sudo systemctl start "${units[@]}"
  sleep 20
  say "  activos: $(systemctl is-active "${units[@]}" | grep -c '^active') de $n"
  say "  memoria despues: $(free -m | awk '/Mem/{print $7}') MB disponibles, swap usado $(free -m | awk '/Swap/{print $3}') MB"
  say "  Anotalo en abrimos-infra (docs/2026-11-24-session-log.md): IP nueva, netplan y servicio."
}

if [ "$ONLY_VERIFY" = 1 ]; then
  step_verify
  exit $?
fi

step_network
if [ "$DRY" = 1 ]; then
  say "== 2. verificar $IP"
  say "  [dry-run] curl --interface $IP a cloudflare (loc=GT) y scripts/check_ip.js $IP"
else
  step_verify
fi
if [ "$NO_SERVICE" = 1 ]; then
  say "Listo hasta el paso 2. Faltan 3 y 4 (reparto y servicios): corre de nuevo sin --sin-servicio."
  exit 0
fi
step_service
