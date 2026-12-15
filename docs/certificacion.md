# Certificación del SII como emisor con software propio

Esta guía describe, paso a paso, cómo una empresa chilena obtiene del SII la autorización para emitir DTE con **software propio**, usando `scripts/certificacion.ts`. Se escribió a partir de una certificación **completa**, hecha en diciembre de 2026: la empresa aprobó el set de pruebas, la simulación, el intercambio y las muestras impresas, e hizo la declaración de cumplimiento. El paso a producción (etapa 6) está documentado según el código y lo que indica el SII.

Dos avisos antes de empezar:

- **El SII autoriza a la empresa, no al software.** Cada empresa debe pasar su propia certificación con su RUT, su certificado digital y su representante legal. Nada de lo que hay aquí «certifica» este software.
- **El SII cambia sus portales y procesos.** Los nombres de páginas y botones son los que se vieron en 2026. Úsalos como guía; si el portal dice otra cosa, manda el portal.

## Panorama

| Etapa | Qué es | Dónde se hace |
|---|---|---|
| 0. Postulación | El representante legal postula a la empresa como emisora de DTE y obtiene acceso al ambiente de certificación. | Sitio del SII (www.sii.cl), con el certificado del representante legal. |
| 1. Set de pruebas | Emitir un conjunto fijo de documentos que el SII entrega, más los libros de compra y venta. | Script `set` y `libro`; el resultado se declara en el portal de certificación. |
| 2. Simulación | Emitir entre 20 y 100 documentos de operación real, de todos los tipos que vas a certificar. | Script `simulacion`. |
| 3. Intercambio | Recibir un envío de prueba del SII y responderlo con tres XML firmados. | Script `intercambio`; se sube en `www4.sii.cl/pfeInternet/`. |
| 4. Muestras impresas | Subir los PDF de los documentos para que el SII revise el formato de impresión y el timbre. | Script `muestras`; se sube en `www4.sii.cl/pdfdteInternet/`. |
| 5. Declaración de cumplimiento | El representante legal declara que cumple los requisitos. El SII autoriza a la empresa como emisora. | Portal del SII. |
| 6. Producción | CAF de producción y paso de ambiente. | [operacion.md](operacion.md#6-paso-a-producción). |

Qué está verificado en la práctica: las etapas 0 a 5 se completaron con el SII real. La 6 es el paso a producción de cada empresa.

Todas las etapas técnicas corren contra el **ambiente de certificación** (`maullin.sii.cl`). El script se niega a correr si la empresa no está en `certificacion`.

## Antes de empezar

1. **Empresa y certificado cargados** en ambiente `certificacion` ([operacion.md](operacion.md#1-cargar-la-empresa-y-su-certificado)). El titular del certificado debe poder actuar por la empresa en el SII.
2. **Prueba de token**: `node --import tsx scripts/probar-token.ts certificado.pfx` debe responder «token obtenido». Si falla, no sigas: el error exacto del SII indica el problema (certificado no habilitado en la cuenta, empresa no postulada, etc.).
3. **CAF de certificación de cada tipo** que vayas a certificar (33, 34, 46, 56 y 61), con holgura ([operacion.md](operacion.md#3-cargar-caf-folios)). **El SII limita cuántos folios entrega por solicitud en certificación.** El set usa pocos folios por tipo, pero la simulación necesita entre 20 y 100 documentos repartidos entre los tipos. Pide varios CAF por tipo **antes** de empezar la simulación. El script comprueba los folios disponibles antes de reservar ninguno, así que un set a medias no quema folios.
4. **`CORREO_PRUEBAS` definido** ([configuracion.md](configuracion.md#correo_pruebas)). En certificación, el directorio del SII lista casillas de empresas reales: con la empresa en certificación, todo correo a un receptor (intercambio y contacto) se desvía a `CORREO_PRUEBAS`. Sin esa variable, se mandaría a la casilla por defecto del código.
5. **Almacén S3 configurado**: los lotes de certificación guardan su XML ahí.
6. Una carpeta de trabajo **fuera del repo** para los archivos del SII (set, XML de envío, PDF). No los commitees: ver [seguridad.md](seguridad.md).

Dentro del contenedor, los comandos son `node --import tsx scripts/certificacion.ts <subcomando> ...`. En desarrollo, `pnpm tsx scripts/certificacion.ts ...`. Los archivos de entrada deben estar donde corre el script.

Subcomandos:

```
certificacion.ts set <archivo.txt> [--receptor <rut>] [--atencion <n>] [--empresa <rut>] [--fecha AAAA-MM-DD] [--intento <n>] [--resubir | --trackid <n>]
certificacion.ts simulacion <archivo.json> [--empresa <rut>] [--resubir | --trackid <n>]
certificacion.ts estado <trackId>
certificacion.ts intercambio <EnvioDTE-del-SII.xml> <carpeta-salida> [--rechazar <folio|tipo:folio>]... [--recinto <texto>] [--ignorar-timbre] [--empresa <rut>]
certificacion.ts muestras <trackId>... <salida.pdf>
certificacion.ts libro venta <trackId>... --notificacion <n> [--periodo AAAA-MM] [--salida <archivo.xml>]
certificacion.ts libro compra <compras.json> --notificacion <n> [--periodo AAAA-MM] [--salida <archivo.xml>] [--empresa <rut>]
```

Con más de una empresa cargada hay que indicar cuál con `--empresa <rut>`.

## 0. Postulación

La hace el **representante legal** de la empresa en el sitio del SII, con su certificado digital, en la sección de factura electrónica: postula a la empresa como emisora de DTE con software propio. El SII habilita entonces el **ambiente de certificación** para la empresa.

Con eso el representante (o quien tenga permisos) puede entrar al portal de certificación (`maullin.sii.cl`) y **descargar el set de pruebas**.

Detalles que ahorran tiempo:

- El certificado con que se entra al portal debe estar habilitado para autenticar en el SII (no solo para firmar). Si el SII rechaza el ingreso con un código de «certificado no habilitado», el titular debe activarlo en las opciones de autenticación de su cuenta del SII.
- Quien opere el script usa el certificado de la empresa cargado en el servicio, no la clave tributaria. Esta no se usa en ningún punto.

## 1. Set de pruebas

### Descargarlo

En el portal de certificación, descarga el set de pruebas. Es un **archivo de texto** en ISO-8859-1 (Latin-1) con varios sets. En el archivo real que se usó venían, entre otros:

- **SET BASICO**: facturas (33), notas de crédito (61) y notas de débito (56).
- **SET FACTURA EXENTA**: facturas exentas (34) y sus notas.
- **SET BASICO CASO GENERAL DE EMISOR DE FACTURA DE COMPRA**: facturas de compra (46) y sus notas.
- Libros de ventas y de compras (pide libros; ver más abajo).
- Otras secciones (guías de despacho, exportación) que este proyecto no emite: el script las salta con un `aviso:` y no afectan.

Cada set tiene un **número de atención**. Hay que emitir cada set por separado y mandar cada uno como un solo envío.

El archivo del set **no se commitea** ni se comparte: lleva datos de la empresa.

### Emitir

```bash
node --import tsx scripts/certificacion.ts set set-de-pruebas.txt --atencion <numero_de_atencion>
```

Qué hace el script:

1. Lee el texto (UTF-8 o Latin-1) y arma un documento por caso. Entiende las tablas con y sin cantidad o unidad de medida, los descuentos, los motivos de referencia y que cada nota apunte a «CORRESPONDIENTE A CASO n». Si algo del archivo no se entiende, se detiene con un error: **nunca descarta un set en silencio**.
2. Verifica que haya folios suficientes de cada tipo en certificación. Si no, se detiene antes de reservar ninguno.
3. Reserva los folios, firma todos los documentos y los sube **en un solo EnvioDTE** (el SII exige el set completo en un envío).
4. Imprime caso, folio y el **trackId** (número de envío).

Opciones que importan:

- `--atencion <n>`: obligatorio si el archivo trae varios sets.
- `--receptor <rut>`: el set no nombra al receptor. Por defecto, el receptor es **la propia empresa**. Con esta opción, uno con ese RUT.
- `--fecha AAAA-MM-DD`: el set no trae fechas; se usa la de hoy (en Chile). Si los documentos de ese set ya existen, **conservan** la fecha con que se emitieron: así repetir el comando otro día informa el trackId en vez de dar un falso conflicto.
- Casos con **total cero**: una nota que solo corrige texto (código 2) no lleva montos, y la nota de débito que anula una nota de crédito de total cero también suma cero. El SII los acepta en certificación y el script los permite solo en esos casos.

Los documentos quedan en la base como documentos del servicio interno `certificacion` (visibles por la API, con clave `cert-<atención>-<caso>`). El worker **no los toca**: no se suben por separado ni se mandan correos.

### Seguir el estado

```bash
node --import tsx scripts/certificacion.ts estado <trackId>
```

Consulta el envío en el SII. Mientras esté en proceso, repite pasados unos minutos. Con un resultado final, lo copia al envío y a todos sus documentos. Los estados finales son «aceptado», «aceptado con reparos» o «rechazado». Un rechazo total del envío trae un código: `RSC` (error de esquema), `RFR` (error de firma) o `RCT` (error de carátula).

Si el SII rechaza el set y tienes que mandar uno corregido, repite el comando con `--intento 2` (o 3, etc.): usa un lote nuevo con **folios nuevos**. Sin esto, el sistema te dice que la clave ya existe con otro contenido.

### Reintentos y subidas ambiguas

- Repetir el mismo comando **no reserva folios nuevos, no duplica documentos y no vuelve a subir** un envío que ya tiene trackId (informa el existente).
- Si la subida se corta a medias (timeout, respuesta cortada), el envío pudo haber llegado al SII. El script se niega a subir de nuevo hasta que lo verifiques: mira en el portal el estado de tus envíos de certificación. Si el envío figura, anota su número con `--trackid <n>` (no sube nada; después usa `estado <n>`). Si no figura, repite con `--resubir`.

### Libros de compra y de venta

Si tu set pide libros, se generan con:

```bash
node --import tsx scripts/certificacion.ts libro venta <trackId>... --notificacion <n> [--periodo AAAA-MM] [--salida libro-ventas.xml]
node --import tsx scripts/certificacion.ts libro compra compras.json --notificacion <n> [--periodo AAAA-MM] [--salida libro-compras.xml]
```

- `--notificacion` es el **folio de notificación**: el número que el SII entrega con el set de libros.
- **Ventas** se arma con los documentos de uno o más envíos ya emitidos (los montos salen del XML guardado). Una factura de compra (46) del lote no va en ventas: va en compras.
- **Compras** sale de un JSON con las compras que pide el set: un arreglo de líneas, o `{ "factorProporcionalidad": 0.6, "compras": [ ... ] }`. Cada línea usa los campos del `<Detalle>` del libro en camelCase: `tipoDoc`, `nroDoc`, `fchDoc`, `rutDoc`, `rznSoc`, `tasaImp`, `mntExe`, `mntNeto`, `mntIva`, `mntTotal`, `ivaUsoComun`, `ivaNoRec: [{codigo, monto}]`, `mntActivoFijo`, `mntIvaActivoFijo`, `otrosImp: [{codigo, tasa, monto}]`, `ivaRetTotal`, `ivaRetParcial`, `tpoDocRef`, `folioDocRef`, `anulado`. Un campo desconocido es un error. Con IVA de uso común hay que dar el factor de proporcionalidad.
- Sin `--periodo`, se toma el mes de las fechas de los documentos; si hay más de un mes, pide el período.
- Se escriben firmados, en ISO-8859-1 y **validados contra el XSD** del libro antes de salir.
- Los libros se envían al SII por el portal de certificación; verifica en el portal el formulario que corresponde.

Hay constantes del libro marcadas `VERIFICAR` en `src/certificacion/libros.ts` (por ejemplo, cómo cuentan los anulados en `TotDoc`, o el signo de las notas de crédito en ventas). Son decisiones que el XSD no resuelve; si el SII rechaza un libro, el mensaje suele apuntar a cuál.

### Declarar el avance en el portal

Cuando el envío del set queda aceptado, hay que **declarar el avance** en el portal de certificación, donde el SII pide identificar el envío (su número de envío, el trackId) de cada set emitido. Cada set se declara por separado. Verifica en el portal el formulario y los nombres exactos, que pueden cambiar.

## 2. Simulación

La simulación es la prueba de que sabes emitir documentos **como lo harás de verdad**. El formulario del SII exige:

- **Datos de operación real**: documentos con aspecto de ventas reales (receptores, ítems y montos verosímiles), no copias del set.
- **Todos los tipos que vas a certificar** (33, 34, 46, 56 y 61, los que correspondan).
- **0 reparos**.
- **Entre 20 y 100 documentos.** El script acepta desde 10, pero **usa al menos 20**: es lo que pide el SII.
- **Enviada en el mes en curso o en el anterior.**

Prepara un archivo JSON con la lista de documentos. Cada elemento es **el mismo cuerpo** que `POST /v1/empresas/:rut/documentos` ([api.md](api.md#emitir)):

```json
[
  {
    "tipo": 33,
    "fechaEmision": "2026-12-10",
    "receptor": { "rut": "11.111.111-1", "razonSocial": "Cliente de Ejemplo Ltda", "giro": "Comercio", "direccion": "Calle Falsa 456", "comuna": "Providencia" },
    "items": [ { "nombre": "Servicio de ejemplo", "cantidad": 2, "precioUnitario": 10000 } ]
  }
]
```

Las notas (56 y 61) necesitan `referencias` con el **folio real** de un documento que ya exista. A diferencia del set, la simulación no resuelve referencias entre los documentos de la misma lista, así que las facturas a las que apuntarán tus notas deben estar emitidas antes (por ejemplo, con la API, con la empresa aún en certificación) y sus folios van escritos en el JSON. Las fechas de emisión no pueden ser futuras ni de más de 60 días atrás.

```bash
node --import tsx scripts/certificacion.ts simulacion simulacion.json
node --import tsx scripts/certificacion.ts estado <trackId>
```

Sube un único envío. Repetir el mismo archivo reanuda el mismo lote (el identificador sale de la huella del contenido). Con **0 reparos** como meta, si el estado sale «aceptado con reparos», mira el detalle y corrige antes de declarar.

Se declara en el portal igual que el set.

## 3. Intercambio

El SII manda al postulante un **envío de prueba** (un EnvioDTE con DTE de un emisor de prueba del SII, dirigido a tu empresa) y pide de vuelta **tres respuestas firmadas**.

1. Descarga el **XML de envío** desde `https://www4.sii.cl/pfeInternet/`.
2. Genera las respuestas:

   ```bash
   node --import tsx scripts/certificacion.ts intercambio EnvioDTE-del-SII.xml ./respuestas --ignorar-timbre
   ```

   Escribe en `./respuestas`, firmados y en ISO-8859-1:

   | Archivo | Nombre en el SII |
   |---|---|
   | `respuesta-recepcion.xml` | Respuesta de Intercambio (`RecepcionEnvio`) |
   | `envio-recibos.xml` | Recibo de Mercaderías (`EnvioRecibos`) |
   | `resultado-dte.xml` | Resultado de Aprobación Comercial (`ResultadoDTE`) |

   Imprime el código de recepción de cada DTE: **míralo antes de subir**. Por defecto todo se acepta. Si el set te pide rechazar un documento, usa `--rechazar <tipo>:<folio>` (repetible); un DTE rechazado queda con estado 2 en el resultado y sin recibo de mercaderías. `--recinto` fija el lugar de recepción que va firmado en cada recibo (por defecto, la dirección de la empresa).
3. Sube los tres archivos en la misma página del SII donde descargaste el envío.

Lecciones:

- **El timbre de los DTE de prueba del SII no verifica.** Los DTE del envío de prueba traen un timbre (`FRMT`) que **no verifica contra su propio `DD`** (se comprobó a mano). La recepción estricta del sistema los dejaba como «no recibidos» (código 99), y entonces el SII no recibía lo que esperaba que se aceptara. La opción `--ignorar-timbre` deja de exigir el timbre **solo en este paso**; el esquema, la firma y el RUT receptor se siguen exigiendo. Con ella, el SII validó bien las tres respuestas. **No uses `--ignorar-timbre` para nada más**: en la recepción real, un timbre inválido debe rechazarse.
- **«Usuario no está autorizado por la Empresa para ingresar a esta opción».** Puede aparecer al subir aunque el usuario tenga todos los permisos. Suele ser un problema de **sesión**: vuelve a autenticarte con certificado entrando por el portal de certificación (`maullin`) y regresa a la página de intercambio. Se resolvió así.
- Cada respuesta lleva un `IdRespuesta` y un `CodEnvio` que salen de una secuencia en la base: no se repiten aunque ejecutes el comando varias veces.

## 4. Muestras impresas

El SII revisa que tu PDF cumpla el formato de impresión: timbre PDF417 legible, datos del CAF, copia cedible.

1. Genera el PDF de muestras de los envíos que quieras presentar:

   ```bash
   node --import tsx scripts/certificacion.ts muestras <trackId_set_1> <trackId_set_2> <trackId_simulacion> muestras.pdf
   ```

   El PDF trae, por cada documento (ordenados por tipo y folio dentro de cada envío), la **copia tributaria** y, en los tipos **33, 34 y 46**, la **copia cedible** en la página siguiente. Cada copia es una página.

2. En `https://www4.sii.cl/pdfdteInternet/` crea una **revisión**. Pide el RUT de la empresa y el RUT del proveedor: con software propio, **ambos son la misma empresa**.

3. La aplicación **lista qué PDF espera**: todos los documentos del set de pruebas con su copia tributaria y, en 33, 34 y 46, la cedible; y **una muestra de cada tipo** de la simulación, con su cedible.

4. **Sube un PDF por documento y copia.** El PDF que genera el script trae todas las páginas juntas: hay que separarlo, por ejemplo con `pdfseparate` (paquete `poppler`):

   ```bash
   pdfseparate muestras.pdf pagina-%d.pdf
   ```

   Cada `pagina-N.pdf` es una copia. Arma la correspondencia según el orden del PDF y lo que lista la aplicación del SII.

5. Súbelos con el botón **«Seleccionar archivos»** del navegador, a mano. **No lo hagas con automatización del navegador**: así devolvió error 500 en cada archivo; subidos a mano, los mismos PDF pasaron.

6. Cada fila debe quedar en **verde en las cuatro columnas: Timbre, CAF, TED y Validación**. Los que fallen se **eliminan** y se vuelven a subir: **el SII agrega, no reemplaza**. Si dejas el viejo, convive con el nuevo.

7. Cuando todo está en verde, **«Enviar al SII»**.

La revisión la hace una persona del SII. En el caso real, las muestras se enviaron cerca de la medianoche y el correo de aprobación (de `certificacion_impresos_dte@sii.cl`, al correo de contacto de la empresa) llegó a la mañana siguiente, en la **primera revisión**. Puede tardar más: no cuentes con que sea igual.

## 5. Declaración de cumplimiento y autorización

Con las muestras aprobadas, el correo del SII lo dice: el **representante legal** debe hacer la **declaración de cumplimiento** en el portal.

1. En el menú del ambiente de certificación (`maullin.sii.cl/cvc/dte/certificacion_dte.html`) entra a **«Declaración de Cumplimiento de Requisitos»**, con el certificado del representante legal.
2. La página pide marcar que la empresa cuenta con procedimientos para: gestión de CAF, foliación controlada, respaldo de documentos, envío al SII, intercambio con otros contribuyentes (incluido el recibo de mercaderías de la Ley 19.983), cuadratura de envíos aceptados, rechazados y con reparos, y administración de contingencias. **El SII puede auditarlo**: tenlos escritos de verdad, no solo marcados.
3. Abajo lista los tipos que quedarán autorizados, según las actividades de la empresa. Revisa que estén todos los que vas a emitir.
4. Al confirmar, el SII responde que la empresa «ha cumplido con los requisitos para ser emisor» y muestra los **correos y usuarios que pasan a producción**.

**Revisa ahí el correo de intercambio («Mail Contacto Empresas»).** Es donde los proveedores mandarán sus DTE en producción, y debe ser el buzón que lee el servicio (`BUZON_RECEPCION`, ver [configuracion.md](configuracion.md)). En el caso real no coincidía con el buzón configurado, y nada en el proceso lo advierte.

Con eso:

1. Pide los **CAF de producción** (los de certificación no sirven) y cárgalos con `ambiente = produccion`.
2. Confirma en el SII que el **correo de intercambio** de la empresa es el buzón que lee el servicio.
3. Corre el paso a producción: [operacion.md](operacion.md#6-paso-a-producción) (`scripts/pasar-a-produccion.ts`).

## Errores conocidos del SII y cómo se resolvieron

Cada lección lleva una etiqueta que dice cuánta confianza tiene:

- **Confirmado**: se reprodujo el problema y se comprobó el arreglo.
- **Causa clara**: el mensaje del SII dice qué falla y el código lo evita; el código vigente fue aceptado por el SII, pero no se hizo un envío aislado que pruebe ese arreglo solo.
- **Hipótesis**: se aplicó una corrección que parece razonable; no se pudo aislar su efecto.

En conjunto, el código vigente tiene todos estos arreglos y con él el SII aprobó todas las etapas de la certificación.

### «Line too long (4090)»: líneas demasiado largas

**Causa clara.** El SII rechazó los envíos con `RSC – Rechazado por Error en Schema, (ENV-3-0) CHR-00002: Line too long (4090)`. Todo el XML iba en una sola línea. El SII rechaza cualquier línea de **4090 caracteres o más**.

Arreglo: poner saltos de línea (LF) **solo entre una etiqueta y la siguiente** y **siempre antes de firmar** lo que los contiene. La firma (`<Signature>`) se formatea al crearla (base64 a 76 caracteres por línea). Reglas que no se rompen:

- **Nunca** meter saltos de línea dentro del `<TED>`: el `FRMT` firma el `<DD>` byte a byte.
- **Nunca** modificar bytes cubiertos por una firma después de firmarla.
- **Nunca** hacer un `replace` global sobre el sobre: tocaría el `SignedInfo` de los DTE internos.

Hay un resguardo (`asegurarLineasCortas`, máximo 4000) sobre el XML final de cada generador.

### «DTE-3-505 Firma DTE Incorrecta»

**Hipótesis.** El SII rechazó cada DTE con `(DTE-3-505) Firma DTE Incorrecta` aunque la firma del sobre pasaba y una verificación local con `xmlsec1` validaba todas las firmas. Tras descartar varias ideas, el código vigente aplica **dos cambios**, ninguno de los cuales se pudo aislar con un envío:

1. **Un solo `Transform`, `enveloped-signature`**, en la `<Reference>` de cada DTE y de cada libro. El digest sigue siendo SHA1 sobre C14N 1.0 inclusivo (el valor es idéntico con o sin esa variante). El `SetDoc` del sobre y las respuestas de intercambio siguen con el transform de C14N.
2. **No quitar los `xmlns` del DTE al meterlo en el EnvioDTE.** La raíz del DTE es `<DTE xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="1.0">` y debe entrar **tal cual** en el sobre. Hipótesis: el SII extrae el DTE y recalcula el digest con las declaraciones que trae el propio `<DTE>`; si se las quitaste, no coincide.

Descartado: dejar solo el `xmlns` por defecto (sin `xmlns:xsi`). Se probó con un envío de un solo DTE y salió igual con 505.

**Qué se sabe y qué no.** El código vigente lleva ambos cambios y el SII aprobó el set después. Ningún envío aisló cuál fue el decisivo. Si estás armando tu propia implementación, aplica los dos.

### El `FormData` de undici corta archivos de ~100 KB

**Confirmado.** Subir el envío con el `FormData` de undici funcionaba con archivos de 30 KB (`HTTP 200 RECEPCIONDTE`) y fallaba con uno de ~100 KB: `other side closed` (`UND_ERR_SOCKET`) a los ~650 ms. Se comprobó contra `maullin` con el mismo token y campos. Con el multipart armado **a mano**, como un solo `Buffer` con `content-length` explícito, el mismo archivo de 100 KB respondió `200 RECEPCIONDTE`.

Arreglo (`cuerpoMultipart` en `src/sii/envio.ts`): partes `rutSender`, `dvSender`, `rutCompany`, `dvCompany` y `archivo`; los bytes del XML tal cual (ISO-8859-1, sin recodificar); un boundary aleatorio que no aparece en el archivo. **Toda subida multipart al SII debe usar ese helper.**

### `LBR-3 Falta [MntNeto MntExe MntIVA]` en el libro

**Causa clara.** El libro de ventas fue rechazado como «Descuadrado», con `LBR-3 Falta [MntNeto MntExe MntIVA]`, en las notas de **monto cero** (una nota de crédito que solo corrige texto y la nota de débito que la anula): no traían ninguno de los tres campos. El SII exige al menos uno.

Arreglo: el `<Detalle>` emite `<MntExe>0</MntExe>` explícito cuando no hay `MntNeto`, `MntExe` ni `MntIVA` positivos. No cambia los totales del período.

### «Los Valores de la Linea 1 del Detalle No Cuadran»

**Causa clara.** El XSD exige `PrcItem` ≥ 0,000001, y una línea con `QtyItem` pero sin `PrcItem` hace que el SII rechace la nota con ese mensaje. Para una nota que solo corrige texto, la línea lleva solo `NmbItem`, `DscItem` y `MontoItem` 0, **sin** cantidad, precio, `IndExe` ni unidad.

### «Datos de Impuesto Retenido No Corresponde»

**Causa clara.** La factura de compra (46) retiene el IVA total (código de impuesto 15: el total del documento es neto + exento + IVA − retención). Las notas que la corrigen también deben llevar la retención o el SII las rechaza. Si una nota (56/61) referencia una 46, la retención se deduce; si corrige una 46 **a través de otra nota** (por ejemplo, la nota de débito que anula la nota de crédito de una 46), hay que marcar `retencionIvaTotal: true` en la solicitud.

### Notas exentas con montos afectos

**Causa clara.** El SII rechaza una nota exenta con montos afectos. En los casos «corrige giro» sobre un documento exento, la glosa de la nota va como ítem **exento**, igual que el documento original.

### El PDF417 del timbre: modo byte, ISO-8859-1

**Confirmado (indirectamente).** El timbre (`TED`) está firmado como bytes ISO-8859-1. El PDF417 debe codificar **esos mismos bytes** (modo byte), no una recodificación a UTF-8: si cambia un solo byte, la firma deja de verificar al escanearlo. Se genera con `bwip-js` con `binarytext: true`, corrección de errores de nivel 5. Las muestras subidas al validador del SII quedaron verdes en Timbre, CAF, TED y Validación.

### El `.pfx` exportado de macOS no se abre con OpenSSL 3

**Confirmado.** Un `.pfx` exportado desde el llavero de macOS viene cifrado con RC2 o 3DES. OpenSSL 3 lo rechaza: `Unsupported PKCS12 PFX data` / `ERR_CRYPTO_UNSUPPORTED_OPERATION`. Por eso el proyecto **no** le pasa el `.pfx` al TLS de Node: lo lee con `node-forge` (`leerPfx`) y, cuando necesita TLS de cliente, usa `{ key: llavePrivadaPem, cert: certificadoPem }`.

### Semilla y token con el certificado real

**Confirmado.** En certificación (`maullin`), el flujo semilla → firma de la semilla → token funciona con un certificado real de una certificadora chilena. El token se usa como cookie `TOKEN` en la subida y en las consultas.

### Codificación ISO-8859-1

**Causa clara.** Todo lo que va al SII es ISO-8859-1.

- Los textos que no caben en ISO-8859-1 (emojis, comillas tipográficas) se rechazan en la validación con un mensaje claro, antes de emitir.
- Los archivos CAF vienen en ISO-8859-1: leerlos como UTF-8 corrompe las tildes de la razón social.
- Los XML y libros se escriben en ISO-8859-1 con la declaración correspondiente.
- Largos máximos según el XSD: unidad de medida 4 caracteres (no se recorta: es error), nombre de ítem 80, razón social 100; en el timbre, razón social del receptor y primer ítem se cortan a 40.

### Envío rechazado vs. envío perdido

**Causa clara.** Un envío que cae a medias puede haber llegado al SII. Subirlo de nuevo sin verificar puede duplicarlo. El sistema marca el envío como «pudo haber llegado» **antes** de subir y consulta al SII antes de repetir. En certificación, el script obliga a verificarlo a mano ([arriba](#reintentos-y-subidas-ambiguas)).

### Hay cosas que el SII no documenta

Constantes y comportamientos marcados `VERIFICAR` en el código (códigos de respuesta del servicio de aceptación o reclamo, ruta del archivo de contribuyentes autorizados, cómo cuentan los libros) son supuestos. Todos se pueden contrastar con tráfico real; si descubres que alguno es distinto, un PR es bienvenido.
