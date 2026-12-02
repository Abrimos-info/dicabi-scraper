# 2026-12-01: tres Chrome no entran en el VPS de IPXON

## Qué pasó

El 2026-12-01 a las 21:16 (hora de México) se lanzó la primera corrida larga de `batch.js` en el VPS de IPXON: 3 procesos, uno por IP (.18, .20 y .21), con `--source-ip`, una consulta cada 30 s por IP, sobre la lista de 465.260 proveedores adjudicados de TeseoETL.

Los tres procesos hicieron 3 consultas cada uno en los primeros 3 minutos y después casi se frenaron. En una hora salieron 10 consultas entre las tres IPs, en vez de unas 360.

## Síntomas

A los 10 minutos:

- Memoria: 1.914 MB usados de 1.967, 53 MB disponibles. El VPS no tiene swap.
- Load average de 55 (1 vCPU).
- Chrome sumaba 2.131 MB de RSS entre los tres navegadores.
- Errores de timeout que no venían de Cloudflare: `Waiting for selector #ctl00_ContentPlaceHolder1_txtDatoBuscar failed`, `No element found for selector: #ctl00_ContentPlaceHolder1_ddlFiltro`. La página no terminaba de cargar a tiempo.
- Algunos `Cloudflare challenge not solved`, uno por IP. `[hipotesis]` los produjo la lentitud, porque el challenge no alcanzaba a resolverse antes del chequeo. Se pone a prueba repitiendo la corrida con memoria suficiente.
- No hubo OOM kill (`dmesg` sin "killed process"). El sistema siguió vivo pero colapsado.

## Dónde se va la memoria

Reparto por proceso a la hora de corrida, cada navegador por separado:

| Proceso | RSS |
|---|---|
| Renderer de la página de DICABI con el informe cargado | 275 a 290 MB |
| Unos 10 renderers chicos, vivos desde el arranque | 23 a 34 MB cada uno, unos 250 MB en total |
| Proceso principal de Chrome | 92 a 96 MB |
| GPU | unos 50 MB |
| 2 procesos utility | unos 50 MB |
| node `batch.js` | unos 60 MB |
| Xvfb | unos 27 MB |

Son unos 700 MB por IP, y 2,1 GB con tres. No entran en 2 GB sin swap, que además comparten con el sistema.

`[hipotesis]` Los renderers chicos son los iframes de otros orígenes (Cloudflare, el visor de Crystal Reports), que con el aislamiento de sitios de Chrome van cada uno en su propio proceso. Se comprueba lanzando un solo Chrome con `--disable-features=site-per-process,IsolateOrigins` y contando los renderers.

## Por qué la prueba del 25/11 no lo mostró

La prueba de sesión reusada (`~/sesion.sh`) corrió 3 Chrome durante unos 3 minutos, 6 NITs por IP. El informe de esa prueba da unos 600 MB para un solo trabajador. Con tres, a los 3 minutos todavía no se había llegado al techo. En la corrida larga el techo llega en los primeros minutos.

## Qué se hizo

- Se frenó la corrida con SIGINT a las 22:25. Quedaron 10 resultados en `~/carga/dicabi/out-*.ndjson`, que se saltean al relanzar.
- Ningún dato se perdió: lo que falló queda en `out-*.ndjson.errors.ndjson` y se reintenta al relanzar.

## Opciones

1. **Bajar la memoria por Chrome**: `--disable-features=site-per-process,IsolateOrigins` (menos renderers), `--disable-gpu`, `--disable-extensions`, y cerrar la pestaña al terminar cada NIT para liberar el renderer del informe. Hay que medirlo antes. Si queda en unos 400 MB por IP, entran las tres.
2. **Un solo Chrome con un contexto por IP**: Puppeteer acepta un proxy por contexto (`createBrowserContext({ proxyServer })`). Se ahorra el proceso principal, la GPU y los utility de dos navegadores, unos 400 MB. A cambio, los contextos no guardan la cookie de Cloudflare en disco entre reinicios.
3. **Swap**: un swapfile de 2 GB como red de seguridad. No resuelve el ritmo si el sistema vive paginando, pero evita el colapso por un pico.
4. **VPS más grande**: IPXON Medium (6 vCPU, 6 GB) a USD 79 por mes, contra USD 27 del actual. Es una decisión de presupuesto.
5. **Menos IPs a la vez**: 2 Chrome en vez de 3. Es lo más simple, pero baja el ritmo a unas 3.300 consultas por día como techo.

## Mediciones posteriores (2026-12-01, noche)

- **La suma de RSS sobrecuenta.** Suma varias veces las páginas compartidas entre procesos de Chrome. Las cifras por proceso de la tabla de arriba son RSS, y por eso la suma da más que la memoria realmente ocupada. Lo confiable es la caída de `MemAvailable` o la suma de PSS (`/proc/<pid>/smaps_rollup`).
- **Un Chrome navegando, con `--disable-features=site-per-process,IsolateOrigins --disable-gpu`:** 5 de 5 NITs, como máximo 5 a 8 renderers (antes unos 10), y `MemAvailable` bajó de unos 1.650 a 780 MB. Unos 870 MB en el pico.
- **Scrapling (StealthySession, Chrome real) con 3 IPs:** 3.596 MB de RSS y 148 MB disponibles, sin terminar ninguna consulta en varios minutos. Descartado.
- **`fetch` desde la pestaña cargada:** un informe de 2 páginas y 2 matrículas en 3,4 s, idéntico campo por campo a la referencia navegando. El botón de búsqueda es `type="image"` y ASP.NET solo registra el clic con `name.x` y `name.y`.
- **Bloqueo de la .20:** a las 22:50 aprox., después de 2 consultas por `fetch` (una con 3 POST seguidos sin intervalo), la .20 recibió la página de bloqueo de regla del WAF ("Se requiere atención", Ray ID a637bb9e8ab85f7a). La .18, con 5 consultas por `fetch` una hora antes, sigue bien. `[hipotesis]` Los encabezados `Sec-Fetch-*` de `fetch` (`mode: cors`, `dest: empty`) distintos de los de una navegación disparan una regla. Se pone a prueba con `fetch` a 30 s en la .21 durante una hora.
