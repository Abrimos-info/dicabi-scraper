# 2026-12-02: corrida en modo fetch, pausa compartida e informes vacíos

Continúa `2026-12-01-memoria-tres-chrome.md`. Horas en México (CST, UTC-6). Los logs del VPS están en UTC.

## Resumen

- `--mode fetch` quedó como modo de la corrida: 1 a 3 s por NIT y unos 300 MB por Chrome. Pasó una hora a 30 s, media hora a 15 s y media hora a 10 s en la .21 sin ningún challenge.
- Después de unas 2 horas de tráfico, DICABI empezó a responder lento (19 a 80 s por NIT) y llegaron challenges a los POST en la .18 y la .21. Se frenó la corrida.
- El 14% de las respuestas viene "vacío": DICABI devuelve la pantalla de parámetros de Crystal Reports en vez del informe. Es por NIT y se repite al reintentar.
- Ahora, ante un challenge en cualquier IP, las tres hacen una pausa compartida de 5 min que se duplica si el challenge vuelve.

## Cronología

- **07:00** prueba programada en cron (`~/carga/probe/manana-dicabi.sh`), después de 8 h sin tráfico: un NIT por IP, .21 navigate, .21 fetch y .18 navigate. Las tres ok, sin challenges.
- Los tres procesos de la prueba terminaron su NIT y quedaron colgados hasta el `timeout`. Causa: el proxy de `--source-ip` dejaba el túnel medio abierto (socket en `CLOSE-WAIT` hacia el puerto 5228 de Google) cuando Chrome cerraba su lado. Arreglado en f773467: cada lado cierra al otro y `batch.js` sale con `process.exit`.
- **08:35** lanzamiento sobre la lista de Sociedad (594.782 NITs, 7 inválidos), en dos mitades: .18 en `navigate` a 30 s y .21 en `fetch` a 30 s.
- Cada Chrome arrancó con 17 pestañas restauradas de corridas anteriores (9 `about:blank` y 8 de DICABI, varias con el iframe de Turnstile), con 529 y 754 MB de PSS y 202 MB disponibles en el VPS. Arreglado en fca67b0: antes de lanzar se borra la sesión guardada del perfil (las cookies quedan) y `batch.js` cierra toda pestaña que no sea la suya. Después: 1 pestaña, 2 renderers, 986 MB disponibles.
- **08:40 y 08:55** la .18 (`navigate`) recibió challenges y cada uno se resolvió con una recarga en 18 s. **08:56** tres challenges seguidos en un minuto, cada uno resuelto y vuelto a aparecer en el paso siguiente del formulario. Se pasó la .18 a `fetch` a 30 s.
- **09:35** la .21 cumplió una hora en `fetch` a 30 s: 115 ok, 0 challenges. Pasó a 15 s.
- **10:06** media hora a 15 s: 107 ok, 0 challenges. Pasó a 10 s.
- **10:25 a 10:45** los intervalos reales subieron a 60 y 87 s sin errores. Con la duración por NIT agregada al log (d8bb971): 19 a 80 s por NIT, contra 1 a 3 s a la mañana.
- **10:46** la .18 recibió `challenge HTTP 403` al POST de búsqueda, aunque la página del formulario cargaba bien. **10:50** lo mismo en la .21. Se frenaron las dos. En total salieron 238 NITs por la .18 y 396 por la .21, en unas 2 h 10 min.
- **11:15** la .20 ya no estaba bloqueada (el formulario carga normal).
- **11:17** relanzamiento con las tres IPs en `fetch` a 15 s y la pausa compartida (02af586). Lo primero que se consultó fueron los 90 vacíos de la mañana, que pasaron a pendientes. Volvieron a salir vacíos y se frenó la corrida para revisarlos.

## Challenges: qué se vio

- `[hipotesis]` Cloudflare castiga la carga completa de la página en cada consulta, no los POST por `fetch`. En las mismas horas, la .18 navegando tuvo rachas de challenges y la .21 con `fetch` ninguno. Se pone a prueba con las tres IPs en `fetch`.
- `[hipotesis]` Lo que se acumula es el tráfico de unas 2 h seguidas: primero DICABI responde más lento, después llegan challenges a los POST. Un `fetch` no puede resolver un challenge, que necesita ejecutar JavaScript en la página. Se pone a prueba con la pausa compartida, viendo si 5 min alcanzan para que vuelva a responder normal.
- Las pestañas restauradas recargaban DICABI en cada arranque, así que sumaban pedidos de más. `[hipotesis]` Eso contribuyó a los challenges del 1/12.

## Informes vacíos

De 634 consultas de la mañana:

- 542 (85%) "No se tienen inmuebles registrados con el nit proporcionado",
- 2 con matrículas,
- 90 (14%) vacías: sin nombre, matrículas ni mensaje.

Las pruebas navegando con Puppeteer del 1/12 también tienen 5 vacías de 21, así que no es un efecto de `fetch`.

Qué devuelve DICABI: la página del informe (unos 42 KB, contra unos 150 KB de un informe con datos), con el visor de Crystal Reports mostrando su formulario de parámetros (`crprompt=param`) en lugar del informe:

```
Parameter Field(s)
  EsConsultaGeneral        True / False
  Usuario                  (texto)
  ExisteConduenios         True / False
  ExisteDuenioEnConduenio  True / False
  NITConduenio             (texto)
```

Crystal pide los valores cuando la aplicación arma el informe sin habérselos pasado. No hay ningún mensaje de error.

Comprobaciones:

- Reintento de 13 de esos NITs: 12 volvieron vacíos y 1 salió con matrículas. Es por NIT, no una falla de un intento.
- Tres NITs que a la mañana dieron "No se tienen inmuebles" lo siguen dando. DICABI no está degradado en general.
- `[hipotesis]` Son NITs que figuran como copropietarios, un camino que la aplicación no resuelve. Lo sugieren los nombres de los parámetros. Se pone a prueba enviando el formulario de parámetros con valores (por ejemplo `EsConsultaGeneral=True`, `Usuario=Consulta Pública`, que es lo que figura en el encabezado de los informes, y `NITConduenio` igual al NIT) y viendo si devuelve el informe.

Si el 14% se mantiene, son unos 83.000 NITs de la lista.

## Cambios en el código (en GitHub)

- f773467: el proxy cierra los túneles cuando un lado termina.
- fca67b0: no se restauran pestañas de corridas anteriores.
- d8bb971: tope de 60 s por POST en `fetch` y duración de cada NIT en el log.
- 02af586:
  - `--pause-file`: pausa compartida entre los procesos de las IPs. Un challenge en cualquiera pausa a todas 300 s × 2^nivel (hasta `--max-backoff`). Si vuelve dentro de los 10 min siguientes a una pausa, sube el nivel, y un éxito lo reinicia. En `fetch`, después de un challenge ya no se recarga en el momento: la recarga es después de la pausa. Un bloqueo de regla sigue con la espera propia de esa IP, para no frenar a las otras.
  - Los informes vacíos son error: su HTML se guarda en `<output>.vacios/` y el NIT queda pendiente. Al retomar, los vacíos que guardaron versiones anteriores no cuentan como hechos.
- `scripts/ipxon-lanzar.sh`: el lanzador del VPS. Frena la corrida anterior de esa IP y lanza la nueva con la pausa compartida y las salidas de todas las IPs como `--done`.

## Estado al cierre

- En el VPS no corre nada. Archivos en `~/carga/dicabi/` (modo 700): `soc-18.ndjson`, `soc-20.ndjson`, `soc-21.ndjson`, sus logs `soc-log-*.txt`, sus vacíos en `soc-*.ndjson.vacios/` y `pausa.json`.
- Hechos: 611 NITs, sin contar vacíos. Pendientes: unos 594.200.

## Pendiente

1. Relanzar las tres IPs en `fetch` a 15 s con la pausa compartida, y medir cuánto tiempo aguantan antes del primer challenge y cuánto dura la pausa necesaria.
2. Probar el envío del formulario de parámetros sobre 2 o 3 NITs vacíos.
3. A 15 s y con 3 IPs, el techo es 17.280 consultas por día: unos 34 días para la lista. A 5 s, unos 11 días y medio, pero eso depende de lo que aguante Cloudflare.

## Tarde: el formulario de parámetros

- El formulario no depende solo del NIT: aparece a veces sí y a veces no, también navegando, y mucho más seguido por `fetch`. Los NITs afectados son justamente los que tienen inmuebles. Por eso, a la mañana, solo 2 de 634 respuestas tenían matrículas.
- 3f34cb1 y 603a25e: cuando `fetch` da el formulario, el mismo proceso reintenta navegando, y si vuelve a aparecer lo responde con `submitParameterValues()` de la página. De 21 reintentos, 14 se recuperaron así y 3 siguieron vacíos. En ninguno el reintento navegando salió sin formulario.
- Combinaciones probadas sobre un NIT recuperado, cuyo informe normal salió 4 veces sin formulario:
  - Con `ExisteConduenios=True`, el informe sale vacío (156 caracteres) en las 8 combinaciones de `EsConsultaGeneral`, `ExisteDuenioEnConduenio` y `NITConduenio`.
  - Con `ExisteConduenios=False`, sale el informe con las mismas matrículas y los mismos condueños (0) que el normal. Pero trae siempre la nota "El NIT … figura unicamente como copropietario(a) en los siguientes inmuebles:", que el informe normal de ese NIT no trae. No la saca ningún valor de `EsConsultaGeneral`, `ExisteDuenioEnConduenio` ni `NITConduenio` (con el NIT o vacío). `Usuario` no se probó.
- Por eso, desde 6c29ed4, lo obtenido respondiendo el formulario lleva `"via": "parameterForm"`, los valores enviados en `parameterForm` y la nota en `parameterFormNote`, no en `note`. `scripts/migrar_parameter_form.py` convirtió los 78 informes guardados antes (copia en `.bak`).
- Sin validar: que `ExisteConduenios=False` no esconda condueños en un NIT que sí los tiene. De 15 informes normales con matrículas, 5 traen condueños. De los recuperados por el formulario, ninguno. Para comprobarlo, al final de la corrida se pueden volver a consultar navegando los NITs `parameterForm` y comparar los que salgan sin formulario.

## 3 y 4/12: servicio, vigía y pausa por IP

- Desde el 2/12 la corrida es un servicio de systemd por IP (`dicabi@18/20/21`) con un vigía cada 5 min (`dicabi-vigia.timer`) que escribe `~/carga/dicabi/estado.log`.
- Intervalo: 9 s aguantó más de 1 h limpio, 7 s 20 min limpio y 5 s recibió un challenge a los 2 min. A 7 s, el 2/12 a las 21:11 (México), la pausa llegó a nivel 2 y el vigía subió el intervalo a 9 s, donde sigue.
- Del 3/12 00:00 al 4/12 08:42 UTC: 22.434 NITs, 0 servicios caídos. Las pausas ocuparon 110 de 380 revisiones (cerca de un tercio del tiempo), en tandas de varias horas, y llegaron a nivel 3 y 4. Las dispararon la .21 (23 veces), la .20 (14) y la .18 (2). Con la pausa compartida, la .21 frenaba a las otras dos. Ritmo en las últimas 24 h: 658 por hora. Sin pausas: unas 950.
- 268cdad: pausa por IP (`pausa-<ip>.json`), por pedido de Martín. La compartida quedó guardada como `pausa-compartida-hasta-2026-12-04.json`.
- Otros errores, pocos y con espera por IP: errores del servidor de DICABI ("Referencia a objeto no establecida como instancia de un objeto.", HTTP 520 de Cloudflare cuando el origen no responde).
- Formulario de Crystal: 4.750 de 28.286 NITs (17%) salieron respondiendo el formulario. Unos 25 por IP siguen vacíos.

## 7/12: disco y caché de Chrome

- El disco pasó del 60% (4/12, después de instalar zram) al 65%. Lo único que crece es la caché HTTP de Chrome de cada perfil: unos 860 MB por perfil, en una base SQLite (`Default/Cache/Cache_Data/sqldb0..2`), unos 30 KB en disco por NIT hecho.
- Tope por defecto de Chromium (`net/disk_cache/cache_util.cc` y `net/disk_cache/sql/`, leídos en `HEAD`, no en el tag 146): con entre 2 y 19,5 GB libres al abrir la caché, 800 MiB de entradas por perfil. Desaloja desde el 95% (760 MiB) hasta el 90% (720 MiB). Cuenta la suma de los 3 fragmentos, sin el WAL.
- Medido el 7/12: 653, 608 y 612 MiB de entradas (`TotalSize` de la tabla `meta`), todavía sin desalojos: las entradas vivas más viejas son del 2/12. Las bases tienen `auto_vacuum = 0`: no se achican, pero reusan las páginas libres. Se espera que dejen de crecer cerca de 1 GB por perfil con el WAL, unos 3 GB entre los tres, con el disco cerca del 68%.
- Desde el 7/12 el vigía anota `cache=` (MB por perfil) y `disco=` en cada línea de `estado.log`, para confirmar que se estabiliza.

## 7/12 tarde: fallas del sitio y espera máxima

- En las últimas 12 h hubo 41 esperas: 24 fueron fallas del sitio de DICABI (12 páginas de error de ASP.NET "DataBinding…", 6 "Sitio en Mantenimiento", 3 "Referencia a objeto no establecida…" y 3 HTTP 520) y 17 challenges de Cloudflare (7 pausas de la .21 hasta nivel 3, 9 de la .20 y 1 de la .18). Entre las 3 y las 6 (México) los tres servicios no avanzaron nada.
- Ritmo de las últimas 24 h: 554 por hora, contra 906 de la semana. Promedio de 72 h: 665 por hora.
- Hasta entonces una falla del sitio esperaba lo mismo que un bloqueo de Cloudflare (5, 10, 20, 40 y hasta 60 minutos). Ahora las fallas del sitio esperan como máximo `--site-backoff` (600 s), y solo los bloqueos de Cloudflare llegan a 1 h.

## 8/12: los socks pasan a ser permanentes y se comparten las 3 IPs

- El rol `ipxon-socks` de abrimos-infra reemplazó los proxies temporales `socks-18/20/21` por `microsocks@18/20/21` (permanentes, 127.0.0.1:10NN, salen por cada IP). La descarga no los usa: sale con `--source-ip`. No hubo ninguna interrupción (ritmo de 980 por hora antes del cambio y 960 después).
- Decisión de Martín: las 3 IPs se comparten entre la descarga y los usos de chocolate por los socks, sin reservar una. Si aparecen pausas nuevas hay que mirar cuánto tráfico pasó por los socks.
- Punto de partida, al 9/12 05:00 UTC: 862 consultas por hora en las últimas 24 h, 922 en las últimas 6, y alguna IP en pausa en 52 de 278 revisiones (19%) en las últimas 24 h.
- El vigía anota ahora `socks=<dicabi>/<guatecompras>`: conexiones por los socks en los últimos 5 min hacia cada destino. Al 9/12, 30 min de log: 0 a DICABI y 4 a `www.guatecompras.gt`, o sea que hoy los socks ya tienen algún uso en Guatecompras.

## 9/12: 5 IPs

- IPXON asignó `170.80.111.25` y `170.80.111.36` (factura 45345). Se sumaron con `scripts/ipxon-agregar-ip.sh 25 36`: netplan, verificación (salida por la IP, `loc=GT` y formulario de DICABI), servicios `dicabi@25` y `dicabi@36`, y reparto de la lista en 5 partes. Nada se repite, porque cada servicio salta lo que hicieron los demás.
- Arranque en frío de un perfil de Chrome nuevo en modo `fetch`: la primera carga recibe un challenge ("Just a moment"), el servicio pausa 5 min, el primer POST vuelve a dar 403 aun con `cf_clearance` y pausa 10 min, y recién ahí sale a 9 s (13:19 a 13:35 UTC, unos 16 minutos). No es un bloqueo de la IP.
- Antes de sumar las IPs: 121.441 NITs hechos (20,4%), 843 por hora en 24 h con 3 IPs.

## 9/12 tarde: intervalo adaptativo apagado, y el reinicio del VPS

- **Intervalo adaptativo** (`--adaptive-steps 14,20,30`, f5a9de6): se probó de 9:20 a 12:30 (México) en la .20, la .25 y la .36, con la .18 y la .21 de control. De 9:20 a 11:00 no hubo ningún challenge y no hubo nada que comparar. Después llegó una tanda: la .20 llegó a 30 s y aun así recibió 4 challenges seguidos, con pausas hasta nivel 3 (40 min), porque el challenge le llega en el primer pedido tras cada pausa sin importar el ritmo. La .25 quedó a 20 s y rindió 126 por hora contra unas 300 de la .36 (adaptativa pero sin challenges) y la .21 (control). La .18, a 9 s fijos, se recuperó sola en 15 min. Bajar de 30 s a 9 s toma unas 2.500 s de consultas buenas, más caro que una pausa de 5 min. Se apagó a las 18:30 UTC quitando `ADAPTIVE` de los `servicio-<ip>.env`. El código queda en `batch.js` como opción apagada.
- **Reinicio del VPS** (9/12, 17:02 UTC, kernel 6.8.0-155): volvieron solos las 5 IPs desde netplan, los 5 servicios de la descarga, los microsocks, el vigía, zram y tailscale, con 0 unidades fallidas. La descarga se cortó unos 4 minutos. La tanda de challenges empezó 5 minutos después, pero ya hubo tandas parecidas las mañanas del 7, 8 y 9/12, y no hay evidencia de que el reinicio la causara.
- Antes del reinicio (9:20 a 11:00 México, 5 IPs): 1.406 por hora sin pausas. Después (11:05 a 12:29): 883 por hora con el 34% de las IPs en pausa.

## 10/12: sobrecarga del VPS y protecciones

- **Qué pasó:** desde las 8:15 (México) una tanda de challenges dejó los 5 Chrome en 1 vCPU. Carga de 8, swap a unas 7.000 páginas por segundo (el día anterior era 0) y 0 consultas por hora durante 15 min. Errores nuevos: `Navigation timeout of 60000 ms exceeded`, `TimeoutError: signal timed out`, `Failed to open a new tab`, y challenges que tardaban 256 y 497 s en "resolverse" en vez de unos 20. No era un bloqueo de Cloudflare: era la máquina ahogada. Fernando estaba conectado sin consumir nada. Se bajó de 5 a 3 servicios (`apagado-25` y `apagado-36`) y en un minuto la carga bajó a 2 y las IPs volvieron a producir.
- **Descartado: reiniciar Chrome por reloj.** La memoria disponible quedó entre 540 y 640 MB por bloque de 2 h durante 21 h, sin tendencia y sin kills por OOM, y los errores de navegador roto fueron 15, todos de la misma hora. La memoria sube con la tanda, no con la edad del navegador.
- **Protecciones nuevas:** tope de 90 s por challenge (cierra la pestaña), relanzar Chrome tras 3 fallas seguidas de navegador, válvula opcional de 800 MB, `protocolTimeout` de 60 s, `Nice=10` en el servicio y un freno por carga en el vigía (apaga las últimas IPs si la carga de 1 min pasa de 6 en dos revisiones, las reactiva de a una cuando la carga de 5 min baja de 2,5 durante tres). Probado con simuladores de página, navegador y `systemctl`.
- **Sigue abierto:** si con esto igual se ahoga, queda un VPS con más CPU (Medium: 6 vCPU y 6 GB).

## 11/12: formulario con ExisteConduenios=True primero

- **Problema:** el formulario de parámetros de Crystal Reports se respondía con `ExisteConduenios=False` (`via: parameterForm`), y con ese valor el informe nunca lista a los copropietarios de una matrícula.
- **Sonda (3 titulares con copropietario conocido, desde la .20):** con `True` el informe lista al copropietario en 2 de 3 (con `NITConduenio` igual al titular en ambos casos, y con el del copropietario solo en uno). En el tercero sale vacío con cualquier valor de `True`. Con `False` ninguno lo lista.
- **Validación (281 titulares de `titulares-coprop.txt`, `--mode form`, 249 consultados antes del tope de 2 h):** `True` listó al copropietario conocido en 191 (77%). En 7 hubo informe con `True` pero sin el copropietario. En 51 salió vacío con `True` y el respaldo con `False` tampoco lo lista. Faltan 32 titulares sin consultar. El respaldo a `False` fue necesario en el 20%.
- **Cambio (1abc505):** `queryNit` con `answerPrompt: true` usa `ExisteConduenios=True`, `ExisteDuenioEnConduenio=False` y `NITConduenio` igual al NIT consultado. Si el informe sale vacío, `batch.js` repite con `answerPrompt: 'false'`. Los valores usados quedan en `parameterForm`. Opción nueva `--mode form` (navega y responde el formulario) para validar. Las 5 IPs se reiniciaron con este código el 11/12 (de a una).
- **Pendiente:** los informes ya guardados con `via: parameterForm` y `ExisteConduenios=False` siguen sin copropietarios. Son 27.151 NITs (no ~9.000), en `~/carga/dicabi/rehacer-coprop.txt` (VPS, modo 600). A ~31 s por consulta son unas 55 horas en 5 IPs. Sin decidir si se rehacen todos o se prioriza.

## 12 al 16/12: modo curl, 8 s y copropietarios automáticos

- **Hallazgo:** con una sesión ASP.NET nueva por consulta (se borran todas las cookies menos `cf_clearance` y `__cf_bm`, GET de la página, postback del filtro "Nit igual a", POST de búsqueda con `.x/.y`) el formulario de parámetros no aparece nunca (0 de 12) y el informe normal sí lista a los copropietarios (9 de 12 conocidos). Con eso el respaldo por formulario no hace falta.
- **Modo `curl`** (`batch.js --mode curl`, helper `scripts/curl_fetcher.py` con `curl_cffi` e `impersonate="chrome"`, saliendo por la IP de origen): no abre un navegador por consulta. Chrome se abre solo para sacar las cookies al arrancar y tras un challenge o una pausa (`cookies-<ip>.json`, modo 600). El análisis da igual que el de Chrome en 35 de 35 NITs con propiedades.
- **CPU:** con Chrome por IP la única vCPU se saturaba. Un Chrome compartido (`chrome_host.js`, `dicabi-chrome.service`) bajó la CPU por IP pero las consultas tardaban 124 a 137 s, y se descartó (el servicio quedó parado). En modo curl la carga baja a 0,1 a 0,3 y el ritmo sube de 600 a 900 por hora a unos 1.800 a 2.100.
- **Límite de Cloudflare:** a 3 s entre consultas (unas 0,85 peticiones por segundo, 3 por NIT) llegó un HTTP 429 con `Retry-After: 432`, mientras Chrome desde la misma IP cargaba bien. Cada sonda durante el bloqueo lo alarga. A 5 s no hubo 429 en 40 consultas. El POST directo sin el postback del filtro no funciona. Que el límite dependa de la huella del cliente es hipótesis.
- **Lentitud del sitio:** con 5 IPs el GET llegó a 8,4 s, el filtro a 6,6 s y la búsqueda a 5,7 s (antes 0,25, 0,12 y 1,8 s), con timeouts de 60 s. Parando 150 s se recuperó. Decisión de Martín: intervalo fijo de **8 s** en las 5 IPs, sin intervalo adaptativo. El vigía no lo sube a 9 s en modo curl.
- **Reparto:** 4 IPs (.18, .20, .21, .25) hacen la descarga principal con `SHARD=i/4` en modo curl. La .36 hace la cola de copropietarios (`MODE=coprop`, ciclos de 400).
- **Cambio automático:** cuando una IP termina su parte (`batch.js` sale con código 10), `ipxon-correr.sh` pasa sola a `coprop_loop` (se apaga con `AUTO_COPROP=0`). La cola la arma `scripts/coprop_lista.py`: titulares con copropietarios, luego copropietarios de cualquier NIT (se siguen las cadenas, sin tope), luego `rehacer-coprop.txt`. Con varias IPs en cola se reparten por `crc32(nit) % N` entre las que tocaron `coprop-vivo-<ip>` en los últimos 30 min. El reparto con varias IPs solo se probó con una, falta verlo en vivo.
- **Contador de fallos:** cada línea de `*.errors.ndjson` lleva `failures` (total corrido de ese NIT) y el resultado exitoso lleva `priorFailures`. No hay lista de reintentos. La cola de copropietarios saca los NITs con 5 fallos o más (`COPROP_MAX_FALLOS`) y los anota en `coprop-descartados.txt` (modo 600) para revisarlos a mano. Al 16/12 hay uno, `1252077-2`.
- **Estado al 16/12 14:50 UTC:** 290.643 de 594.782 (49%), 1.400 a 2.150 por hora, 5 de 5 servicios, load 0,3, disco 78%. La .36 lleva 25.744 NITs de copropietarios. Quedan unos 6,5 días para la principal.
- **Sin verificar:** 1.128 copropietarios tienen el dígito verificador inválido (módulo 11) y están en la cola. No se probó si DICABI los acepta.
