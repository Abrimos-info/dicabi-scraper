#!/usr/bin/env python3
"""
Productividad y pausas de cada IP de la corrida en el VPS de IPXON, leyendo los logs.

    python3 scripts/ipxon_por_ip.py [--desde 2026-12-09T15:20] [--grupo 20,25,36]

Sin --desde usa los ultimos 60 minutos. Con --grupo compara esas IPs contra las demas
(por ejemplo, las que tienen intervalo adaptativo contra las de control).
Cada IP: consultas ok, por hora, pausas, minutos en pausa y porcentaje, nivel maximo,
cambios de escalon del intervalo adaptativo y el intervalo vigente.
"""
import argparse, glob, os, re
from datetime import datetime, timedelta, timezone

D = os.path.expanduser(os.environ.get("DICABI_DIR", "~/carga/dicabi"))


def ips():
    return sorted((re.search(r"servicio-(\d+)\.env", f).group(1) for f in glob.glob(f"{D}/servicio-*.env")), key=int)


def stats(ip, a, b):
    ok = 0
    pauses = []
    level = 0
    ups = downs = 0
    with open(f"{D}/soc-log-{ip}.txt", errors="replace") as f:
        for line in f:
            m = re.match(r"(\S+) ", line)
            if not m:
                continue
            try:
                t = datetime.strptime(m.group(1)[:19], "%Y-%m-%dT%H:%M:%S")
            except ValueError:
                continue
            if t < a or t > b:
                continue
            if re.search(r" ok \d+ms", line):
                ok += 1
            mm = re.search(r"Pausing all IPs (\d+)s \(level (\d+)\)", line)
            if mm:
                pauses.append((t, int(mm.group(1))))
                level = max(level, int(mm.group(2)))
            mm = re.search(r"adaptive interval now (\d+)s \(was (\d+)s\)", line)
            if mm:
                if int(mm.group(1)) > int(mm.group(2)):
                    ups += 1
                else:
                    downs += 1
    span = (b - a).total_seconds()
    paused = sum(min(s, (b - t).total_seconds()) for t, s in pauses)
    try:
        cur = open(f"{D}/soc-{ip}.ndjson.interval").read().strip() + "s"
    except OSError:
        cur = "fijo"
    return dict(ip=ip, ok=ok, per_hour=ok * 3600 / span, pauses=len(pauses), paused_min=paused / 60,
                paused_pct=100 * paused / span, level=level, ups=ups, downs=downs, cur=cur)


def table(rows, title):
    print(title)
    print("   IP   ok   por hora  pausas  min pausa  % pausa  nivel  sube/baja  intervalo")
    for r in rows:
        print(f"   .{r['ip']:<3} {r['ok']:>4} {r['per_hour']:>9.0f} {r['pauses']:>7} {r['paused_min']:>10.0f} {r['paused_pct']:>7.0f}% {r['level']:>6} {r['ups']:>5}/{r['downs']:<4} {r['cur']:>9}")
    tot = sum(r["ok"] for r in rows)
    ph = sum(r["per_hour"] for r in rows)
    pp = sum(r["paused_pct"] for r in rows) / len(rows) if rows else 0
    print(f"   total {tot} consultas, {ph:.0f} por hora, {pp:.0f}% de pausa promedio por IP")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--desde", help="UTC, por ejemplo 2026-12-09T15:20")
    ap.add_argument("--grupo", help="octetos separados por coma para comparar contra el resto")
    args = ap.parse_args()
    b = datetime.now(timezone.utc).replace(tzinfo=None)
    a = datetime.strptime(args.desde, "%Y-%m-%dT%H:%M") if args.desde else b - timedelta(minutes=60)
    print(f"desde {a:%F %H:%M} hasta {b:%H:%M} UTC ({(b - a).total_seconds() / 60:.0f} min)")
    rows = [stats(ip, a, b) for ip in ips()]
    if args.grupo:
        g = set(args.grupo.split(","))
        table([r for r in rows if r["ip"] in g], f"== grupo ({args.grupo})")
        table([r for r in rows if r["ip"] not in g], "== el resto (control)")
    else:
        table(rows, "== todas las IPs")


if __name__ == "__main__":
    main()
