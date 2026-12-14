#!/usr/bin/env python3
"""Prueba: consultar DICABI sin navegador, con curl_cffi y la cookie que saco scripts/cookie_probe.js.

  curl_probe.py COOKIES.json [NIT ...]

Paso A: GET de la pagina de busqueda. Paso B: postback del filtro. Paso C (si hay NIT): la busqueda.
Dice en cada paso si Cloudflare dejo pasar. No guarda el texto de los informes, solo estado y tamanos.
"""
import json, os, re, sys, time
from bs4 import BeautifulSoup
from curl_cffi import requests

URL = "https://dicabienlinea.minfin.gob.gt/dicabi_enlinea/ConsultaEdoMat.aspx"
P = "ctl00$ContentPlaceHolder1$"

c = json.load(open(sys.argv[1]))
imp = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2].startswith("chrome") else "chrome"
nits = [a for a in sys.argv[2:] if not a.startswith("chrome")]
s = requests.Session(impersonate=imp, interface=c["ip"], headers={"User-Agent": c["ua"]})
for k in c["cookies"]:
    s.cookies.set(k["name"], k["value"], domain=k["domain"], path=k.get("path", "/"))


def form_fields(soup, omit_submits=True):
    f = {}
    for el in soup.find("form").find_all(["input", "select", "textarea"]):
        n = el.get("name")
        if not n or el.has_attr("disabled"):
            continue
        t = (el.get("type") or "").lower()
        if omit_submits and t in ("submit", "image", "button"):
            continue
        if t in ("checkbox", "radio") and not el.has_attr("checked"):
            continue
        if el.name == "select":
            o = el.find("option", selected=True) or el.find("option")
            f[n] = o.get("value", o.text) if o else ""
        else:
            f[n] = el.get("value", "")
    return f


def block(r):
    t = r.text
    if r.status_code >= 400 or "Just a moment" in t:
        ray = re.search(r"Ray\s*ID[:\s]*([a-f0-9]+)", t)
        return f"BLOQUEO HTTP {r.status_code}{' ray ' + ray.group(1) if ray else ''}{' (challenge)' if 'Just a moment' in t else ''}"
    return None


t0 = time.time()
r = s.get(URL, timeout=60)
print(f"A GET: {r.status_code} {len(r.text)}b {int((time.time()-t0)*1000)}ms {block(r) or 'ok'}")
if block(r):
    sys.exit(2)
soup = BeautifulSoup(r.text, "html.parser")
f = form_fields(soup)
f.update({"__EVENTTARGET": P + "ddlFiltro", "__EVENTARGUMENT": "", P + "ddlFiltro": "Nit igual a"})
t0 = time.time()
r = s.post(URL, data=f, timeout=60)
print(f"B filtro: {r.status_code} {len(r.text)}b {int((time.time()-t0)*1000)}ms {block(r) or 'ok'}")
if block(r):
    sys.exit(2)
soup = BeautifulSoup(r.text, "html.parser")
print("  caja de busqueda:", bool(soup.find(id="ctl00_ContentPlaceHolder1_txtDatoBuscar")))
for nit in nits:
    time.sleep(float(os.environ.get('PROBE_INTERVAL', '0')))
    f = form_fields(soup)
    btn = soup.find(id="ctl00_ContentPlaceHolder1_btnVerEstado")
    f.update({"__EVENTTARGET": "", "__EVENTARGUMENT": "", P + "txtDatoBuscar": nit, btn["name"] + ".x": "10", btn["name"] + ".y": "10"})
    t0 = time.time()
    r = s.post(URL, data=f, timeout=60)
    sp = BeautifulSoup(r.text, "html.parser")
    msg = sp.find(id="ctl00_ContentPlaceHolder1_lblMensaje")
    viewer = sp.find(id=re.compile("CrystalReportViewer"))
    print(f"C NIT: {r.status_code} {len(r.text)}b {int((time.time()-t0)*1000)}ms {block(r) or 'ok'} mensaje={bool(msg and msg.text.strip())} visor={bool(viewer)} texto={len(viewer.get_text()) if viewer else 0}")
