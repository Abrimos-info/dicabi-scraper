#!/usr/bin/env python3
"""Ayudante de batch.js --mode curl: consulta DICABI sin navegador, con curl_cffi.

Habla JSON por lineas: lee de stdin {"id": NIT} o {"cmd": "cookies"} y escribe en stdout una linea por
pedido: {"id", "text", "pages"} o {"id", "message"} o {"id", "error", "kind", "site"}.

  curl_fetcher.py --ip 170.80.111.25 --cookies cookies-25.json

El navegador solo se usa para sacar la cookie de Cloudflare (cf_clearance), que batch.js guarda en el
archivo de cookies. Cada consulta empieza con una sesion de ASP.NET nueva: con una sesion reusada,
DICABI devuelve el formulario de parametros de Crystal Reports en vez del informe, y ese formulario
con ExisteConduenios=False es lo que ocultaba a los copropietarios. Sesion nueva, informe normal.
Los informes de mas de una pagina siguen con el boton "siguiente" del visor, como batch.js en fetch.
"""
import argparse, json, re, sys
from bs4 import BeautifulSoup, Comment, NavigableString
from curl_cffi import requests

URL = "https://dicabienlinea.minfin.gob.gt/dicabi_enlinea/ConsultaEdoMat.aspx"
P = "ctl00$ContentPlaceHolder1$"
CF_COOKIES = ("cf_clearance", "__cf_bm")
SKIP = {"script", "style", "select", "option", "img", "noscript"}
BLOCK = {"div", "p", "tr", "table", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "form"}


def load_cookies(path):
    c = json.load(open(path))
    return c, [k for k in c["cookies"] if k["name"] in CF_COOKIES]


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


def inner_text(root):
    """Texto del visor como lo daria innerText: un salto de linea entre bloques, tab entre celdas."""
    out = []

    def walk(node):
        if isinstance(node, Comment):
            return
        if isinstance(node, NavigableString):
            out.append(re.sub(r"[ \t\r\n]+", " ", str(node)))
            return
        name = node.name
        if name in SKIP:
            return
        if name == "br":
            out.append("\n")
            return
        block = name in BLOCK
        if block:
            out.append("\n")
        for ch in node.children:
            walk(ch)
        if name in ("td", "th"):
            out.append("\t")
        if block:
            out.append("\n")

    walk(root)
    return "".join(out)


def block_of(r):
    t = r.text
    if r.status_code < 400 and "Just a moment" not in t:
        return None
    ray = re.search(r"Ray\s*ID[:\s]*([a-f0-9]+)", t)
    kind = "block"
    if "Sitio no permitido" in t:
        kind = "geo"
    elif "Just a moment" in t or (r.status_code in (403, 429, 503) and ray):
        kind = "challenge"
    elif r.status_code >= 500:
        return {"error": f"site HTTP {r.status_code}", "site": True}
    return {"error": f"{kind} HTTP {r.status_code}{' (Ray ID: ' + ray.group(1) + ')' if ray else ''}", "kind": kind}


class Fetcher:
    def __init__(self, ip, cookies_path, impersonate="chrome", direct=False):
        self.ip, self.path, self.imp, self.direct = ip, cookies_path, impersonate, direct
        self.reload()

    def reload(self):
        self.meta, self.cf = load_cookies(self.path)
        self.s = requests.Session(impersonate=self.imp, interface=self.ip, headers={"User-Agent": self.meta["ua"]})

    def fresh_session(self):
        self.s.cookies.clear()
        for k in self.cf:
            self.s.cookies.set(k["name"], k["value"], domain=k["domain"], path=k.get("path", "/"))

    def query(self, nit):
        self.fresh_session()
        s = self.s
        r = s.get(URL, timeout=60)
        if (b := block_of(r)):
            return b
        soup = BeautifulSoup(r.text, "html.parser")
        if self.direct:
            # sin el postback del filtro: un pedido menos por NIT. Se manda el filtro y el NIT juntos
            btn = soup.find(id="ctl00_ContentPlaceHolder1_btnVerEstado")
            if not btn:
                return {"error": "no search button on the page", "reload": True}
            f = form_fields(soup)
            f.update({"__EVENTTARGET": "", "__EVENTARGUMENT": "", P + "ddlFiltro": "Nit igual a", P + "txtDatoBuscar": nit, btn["name"] + ".x": "10", btn["name"] + ".y": "10"})
        else:
            f = form_fields(soup)
            f.update({"__EVENTTARGET": P + "ddlFiltro", "__EVENTARGUMENT": "", P + "ddlFiltro": "Nit igual a"})
            r = s.post(URL, data=f, timeout=60)
            if (b := block_of(r)):
                return b
            soup = BeautifulSoup(r.text, "html.parser")
            btn = soup.find(id="ctl00_ContentPlaceHolder1_btnVerEstado")
            if not soup.find(id="ctl00_ContentPlaceHolder1_txtDatoBuscar") or not btn:
                return {"error": "no search box after filter postback", "reload": True}
            f = form_fields(soup)
            f.update({"__EVENTTARGET": "", "__EVENTARGUMENT": "", P + "txtDatoBuscar": nit, btn["name"] + ".x": "10", btn["name"] + ".y": "10"})
        r = s.post(URL, data=f, timeout=60)
        if (b := block_of(r)):
            return b
        if "EsConsultaGeneral0DiscreteValue" in r.text:
            return {"error": "parameter form instead of the report", "kind": "prompt"}
        soup = BeautifulSoup(r.text, "html.parser")
        for msg in soup.find_all(id=re.compile("^ctl00_ContentPlaceHolder1_lblMensaje")):
            if msg.get_text().strip():
                return {"message": msg.get_text().strip()}
        viewer = soup.find(id=re.compile("CrystalReportViewer"))
        if not viewer:
            tail = re.sub(r"\s+", " ", soup.get_text(" "))[-160:]
            return {"error": f"no report viewer in the answer (HTTP {r.status_code}, {len(r.text)} bytes, ends: {tail})", "reload": True}
        m = re.search(r"(\d+)\s*/\s*(\d+)", soup.get_text(" "))
        total = int(m.group(2)) if m else 1
        text = inner_text(viewer)
        nxt = P + "CrystalReportViewer1$ctl02$ctl06"
        for _ in range(2, total + 1):
            btn = soup.find("input", attrs={"name": nxt})
            if not btn:
                break
            f = form_fields(soup)
            f.update({"__EVENTTARGET": "", "__EVENTARGUMENT": "", nxt + ".x": "10", nxt + ".y": "10"} if btn.get("type") == "image" else {"__EVENTTARGET": "", "__EVENTARGUMENT": "", nxt: btn.get("value", "")})
            r = s.post(URL, data=f, timeout=60)
            if (b := block_of(r)):
                return b
            soup = BeautifulSoup(r.text, "html.parser")
            v = soup.find(id=re.compile("CrystalReportViewer"))
            text += "\n" + (inner_text(v) if v else "")
        return {"text": text, "pages": total}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ip", required=True)
    ap.add_argument("--cookies", required=True)
    ap.add_argument("--direct", action="store_true", help="sin el postback del filtro (2 pedidos por NIT)")
    ap.add_argument("--impersonate", default="chrome")
    a = ap.parse_args()
    fetcher = Fetcher(a.ip, a.cookies, a.impersonate, a.direct)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        if req.get("cmd") == "cookies":
            try:
                fetcher.reload()
                res = {"cmd": "cookies", "ok": True}
            except Exception as e:  # noqa: BLE001
                res = {"cmd": "cookies", "ok": False, "error": str(e)}
        else:
            try:
                res = fetcher.query(req["id"])
            except Exception as e:  # noqa: BLE001
                res = {"error": f"{type(e).__name__}: {e}"}
            res["id"] = req["id"]
        sys.stdout.write(json.dumps(res) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
