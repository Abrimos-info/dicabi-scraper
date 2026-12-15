#!/usr/bin/env python3
"""Arma la lista de NITs que corre el servicio de copropietarios (MODE=coprop de ipxon-correr.sh).

Orden: 1) NITs con copropiedad conocida en lo ya bajado (titulares de matriculas con
copropietarios y los copropietarios mismos), 2) la lista de rehacer (informes por
formulario hechos con ExisteConduenios=False). Se excluye lo que ya salio con True.
Se vuelve a correr en cada ciclo, asi entran los copropietarios nuevos de la descarga principal.

  coprop_lista.py DIR SALIDA [--ip IP]    DIR = ~/carga/dicabi

Con --ip, la lista se reparte entre las IPs que estan haciendo copropietarios: las que tienen un archivo
coprop-vivo-<ip> tocado en los ultimos 30 min. Cada una se queda con los NITs cuyo crc32 % N sea su posicion.
"""
import glob, json, os, re, sys, time, zlib

d, out = sys.argv[1], sys.argv[2]
ip = sys.argv[sys.argv.index("--ip") + 1] if "--ip" in sys.argv else None


def norm(s):
    s = re.sub(r"[\s-]", "", str(s)).upper()
    return s[:-1] + "-" + s[-1] if len(s) >= 2 else s


true_done, holders, coowners = set(), set(), set()
files = [f for f in glob.glob(d + "/soc-*.ndjson") + [d + "/hechos.ndjson"]
         if not f.endswith(".errors.ndjson") and os.path.exists(f)]
for f in files:
    for line in open(f, errors="replace"):
        if "coOwners" not in line and "parameterForm\"" not in line and "\"via\":\"curl\"" not in line:
            continue
        try:
            o = json.loads(line)
        except Exception:
            continue
        pf = o.get("parameterForm")
        # ya rehecho: formulario con True, o informe normal de sesion nueva (via curl)
        if (isinstance(pf, dict) and pf.get("ExisteConduenios") is True) or o.get("via") == "curl":
            true_done.add(norm(o["id"]))
        cos = [c for m in o.get("matriculas", []) for c in m.get("coOwners", [])]
        if cos:
            holders.add(norm(o["id"]))
            coowners.update(norm(c["nit"]) for c in cos if c.get("nit"))

rehacer = []
p = d + "/rehacer-coprop.txt"
if os.path.exists(p):
    rehacer = [norm(x) for x in open(p) if x.strip()]

# NITs que ya fallaron muchas veces (mismo conteo que batch.js: lineas viejas suman 1, las nuevas traen el total).
# Se sacan de la cola para que no le quiten tiempo a la IP en cada ciclo, y quedan en coprop-descartados.txt
max_fallos = int(os.environ.get("COPROP_MAX_FALLOS", "5"))
fallos = {}
for f in glob.glob(d + "/*.errors.ndjson"):
    for line in open(f, errors="replace"):
        if '"id"' not in line:
            continue
        try:
            e = json.loads(line)
        except Exception:
            continue
        if not e.get("id") or not (e.get("failures") or e.get("kind") == "empty" or e.get("attempts")):
            continue
        k = norm(e["id"])
        fallos[k] = max(fallos.get(k, 0), e["failures"]) if e.get("failures") else fallos.get(k, 0) + 1
descartados = {k: v for k, v in fallos.items() if v >= max_fallos and k not in true_done}
with open(d + "/coprop-descartados.txt", "w") as fh:
    for k, v in sorted(descartados.items()):
        fh.write(f"{k} fallos={v}\n")
os.chmod(d + "/coprop-descartados.txt", 0o600)

seen, lista = set(true_done) | set(descartados), []
for grupo in (sorted(holders), sorted(coowners), rehacer):
    for nit in grupo:
        if nit not in seen:
            seen.add(nit)
            lista.append(nit)
if ip:
    vivas = sorted(
        os.path.basename(f)[len("coprop-vivo-"):]
        for f in glob.glob(d + "/coprop-vivo-*")
        if time.time() - os.path.getmtime(f) < 1800
    )
    if ip not in vivas:
        vivas = sorted(vivas + [ip])
    pos, n = vivas.index(ip), len(vivas)
    lista = [x for x in lista if zlib.crc32(x.encode()) % n == pos]
    print(f"reparto: IPs vivas {vivas}, esta es la posicion {pos} de {n}", file=sys.stderr)
tmp = out + ".tmp"
open(tmp, "w").write("\n".join(lista) + ("\n" if lista else ""))
os.chmod(tmp, 0o600)
os.replace(tmp, out)
print(f"titulares={len(holders)} copropietarios={len(coowners)} rehacer={len(rehacer)} ya_hechos={len(true_done)} descartados_por_fallos={len(descartados)} lista={len(lista)}", file=sys.stderr)
