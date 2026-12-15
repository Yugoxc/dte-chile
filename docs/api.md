# API

API HTTP/JSON interna. La llaman otros sistemas con credenciales de servicio ([operacion.md](operacion.md#4-crear-credenciales-de-servicio)). No está pensada para exponerse a internet.

En los ejemplos, `$API` es la URL base (por ejemplo `http://localhost:3000`), `$TOKEN` el token del servicio y `<RUT_EMPRESA>` el RUT del emisor.

## Convenciones

- **Autenticación**: cabecera `Authorization: Bearer <token>`. El token se muestra una sola vez al crear el servicio.
- **RUT**: se aceptan con o sin puntos y con guion (`76.xxx.xxx-x` o `76xxxxxx-x`, con los dígitos de tu RUT). El dígito verificador se valida; si no cuadra, `400 {"error":"RUT inválido"}`.
- **Fechas**: `AAAA-MM-DD`. «Hoy» es la fecha de Chile (`America/Santiago`), no UTC.
- **Montos**: enteros en pesos chilenos. IVA 19 %.
- **Errores**: JSON `{"error": "<mensaje>"}`. Un error no controlado devuelve `500 {"error":"error interno"}` sin detalles (el detalle va al log del servidor).
- **Códigos comunes**: `401` sin token o token inválido; `403` el servicio no tiene permiso sobre esa empresa; `404` empresa o recurso inexistente.

## Estados

**Documento emitido** (`estado`):

| Estado | Significa |
|---|---|
| `en_cola` | Recibido, esperando folio y firma. |
| `firmado` | Con folio y XML firmado; falta subirlo al SII. |
| `enviado` | Subido al SII; se consulta su estado hasta que sea final. |
| `aceptado` | El SII lo aceptó. |
| `aceptado_con_reparos` | El SII lo aceptó con reparos (el documento vale). |
| `rechazado` | El SII lo rechazó. El detalle explica el motivo. |
| `error` | Se agotó algo que el sistema no puede resolver solo. Ver [reanudar](operacion.md#5-reanudar-un-documento). |
| `revision` | El SII devolvió algo que el sistema no sabe interpretar. Requiere mirada humana. |

`detalleEstado` trae un texto con el último detalle (motivo de rechazo, reintento agendado, etc.). Es público: no lleva secretos.

**Documento recibido** (`estado`): `recibido`, `aceptado`, `reclamado`, `aceptado_tacito`, `rechazado_recepcion`.

## `GET /salud`

Sin autenticación. Healthcheck.

```json
{ "ok": true, "ambiente": "certificacion", "certificadoVenceEnDias": 214 }
```

`503 {"ok": false}` si la base no responde.

## Emitir

### `POST /v1/empresas/:rut/documentos`

Crea un documento y lo encola. Responde `202` apenas lo guarda: el folio, la firma y el envío al SII ocurren después, en el worker. Para saber el resultado, consulta el documento o recibe el [webhook](#webhooks).

**Cabecera obligatoria**: `Idempotency-Key`: de 1 a 200 caracteres visibles ASCII. Es la defensa contra duplicados:

- La misma clave con el mismo cuerpo devuelve el **mismo documento** (`202`), sin emitir otro. Reintentar es seguro.
- La misma clave con **otro** cuerpo devuelve `409`.
- La clave es única por servicio y empresa.
- Se busca la clave **antes** de validar la fecha, así un reintento de algo ya aceptado funciona aunque ya pasaran 60 días.

**Cuerpo**:

| Campo | Tipo | Obligatorio | Notas |
|---|---|---|---|
| `tipo` | `33 \| 34 \| 46 \| 56 \| 61` | Sí | |
| `fechaEmision` | `AAAA-MM-DD` | Sí | No futura ni de más de 60 días atrás. |
| `receptor.rut` | texto | Sí | |
| `receptor.razonSocial` | texto | Sí | Hasta 100 caracteres. |
| `receptor.giro` | texto | En 33, 46, 56 y 61 | Hasta 40 caracteres. |
| `receptor.direccion` | texto | En 33, 46, 56 y 61 | Hasta 70. |
| `receptor.comuna` | texto | En 33, 46, 56 y 61 | Hasta 20. |
| `receptor.ciudad` | texto | No | Hasta 20. |
| `receptor.correoContacto` | correo | No | Si viene, se le manda el PDF y el XML al aceptarse el documento. |
| `items` | lista (1 a 60) | Sí | Ver abajo. |
| `descuentoGlobal` | `{ tipo: "porcentaje" \| "monto", valor }` | No | Se aplica sobre los ítems afectos. |
| `referencias` | lista | En notas 56 y 61 | Ver abajo. |
| `formaPago` | `1` (contado) \| `2` (crédito) | No | |
| `retencionIvaTotal` | booleano | No | Solo en notas (56/61) que corrigen una factura de compra (46) a través de otra nota. La 46 siempre retiene. |
| `totalEsperado` | entero | No | Si viene, la API calcula el total y lo rechaza (`422`) si no coincide. Evita errores de redondeo entre sistemas. No va al XML. |

Cada `items[]`:

| Campo | Tipo | Notas |
|---|---|---|
| `nombre` | texto | Obligatorio, hasta 80 caracteres. |
| `descripcion` | texto | Hasta 1000. |
| `cantidad` | número | Mayor que 0, hasta 6 decimales. |
| `precioUnitario` | número | **Neto**, hasta 4 decimales. |
| `exento` | booleano | En la 34 todos los ítems deben ser exentos; en la 33 debe haber al menos un ítem afecto. |
| `descuentoPorcentaje` | número | 0 a 100. |
| `unidad` | texto | Hasta 4 caracteres. |

Cada `referencias[]`: `tipoDoc` (número del tipo referenciado, o `"SET"` para el set de pruebas de certificación), `folio` (texto), `fecha`, `codigo` (`1` anula, `2` corrige texto, `3` corrige montos; obligatorio en notas) y `razon` (hasta 90 caracteres).

Todos los textos deben caber en ISO-8859-1: sin emojis ni comillas tipográficas. Los montos (neto, IVA y total) los calcula la API, nunca los envías.

**Respuestas**:

| Código | Cuerpo |
|---|---|
| `202` | `{ "id": "<documentoId>", "estado": "en_cola" }` |
| `400` | Falta `Idempotency-Key`, o RUT inválido. |
| `404` | La empresa no está cargada. |
| `409` | Esa `Idempotency-Key` ya se usó con otro cuerpo. |
| `422` | `{ "error": "solicitud inválida", "errores": [ { "campo": "items[0].nombre", "mensaje": "..." } ] }` con **todos** los problemas encontrados, no solo el primero. |

**Ejemplo**: factura afecta (33).

```bash
curl -sS -X POST "$API/v1/empresas/<RUT_EMPRESA>/documentos" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: pedido-1001" \
  -d '{
    "tipo": 33,
    "fechaEmision": "2026-12-10",
    "receptor": {
      "rut": "11.111.111-1",
      "razonSocial": "Cliente de Ejemplo Ltda",
      "giro": "Comercio",
      "direccion": "Calle Falsa 456",
      "comuna": "Providencia",
      "ciudad": "Santiago",
      "correoContacto": "cliente@ejemplo.cl"
    },
    "items": [
      { "nombre": "Servicio de ejemplo", "cantidad": 2, "precioUnitario": 10000 }
    ],
    "formaPago": 1,
    "totalEsperado": 23800
  }'
# {"id":"cm...","estado":"en_cola"}
```

El neto es 20.000, el IVA 3.800 y el total 23.800.

**Ejemplo**: nota de crédito (61) que anula esa factura.

```bash
curl -sS -X POST "$API/v1/empresas/<RUT_EMPRESA>/documentos" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: anulacion-pedido-1001" \
  -d '{
    "tipo": 61,
    "fechaEmision": "2026-12-11",
    "receptor": { "rut": "11.111.111-1", "razonSocial": "Cliente de Ejemplo Ltda", "giro": "Comercio", "direccion": "Calle Falsa 456", "comuna": "Providencia" },
    "items": [ { "nombre": "Servicio de ejemplo", "cantidad": 2, "precioUnitario": 10000 } ],
    "referencias": [ { "tipoDoc": 33, "folio": "<FOLIO_DE_LA_FACTURA>", "fecha": "2026-12-10", "codigo": 1, "razon": "Anula factura" } ]
  }'
```

Una nota que solo corrige texto (código 2) no lleva montos: su línea va con `precioUnitario: 0`. Es la única excepción a «el total debe ser mayor que cero».

## Consultar documentos emitidos

### `GET /v1/empresas/:rut/documentos/:id`

```json
{
  "id": "cm...",
  "tipo": 33,
  "ambiente": "certificacion",
  "folio": 1,
  "estado": "aceptado",
  "detalleEstado": null,
  "montoTotal": 23800,
  "fechaEmision": "2026-12-10",
  "receptorRut": "11111111-1"
}
```

`folio` es `null` mientras no se le asigna uno. `ambiente` queda fijo al crear el documento. `404` si no existe o es de otra empresa.

```bash
curl -sS -H "Authorization: Bearer $TOKEN" "$API/v1/empresas/<RUT_EMPRESA>/documentos/<ID>"
```

### `GET /v1/empresas/:rut/documentos`

Lista, del más nuevo al más antiguo. Parámetros opcionales:

| Parámetro | Notas |
|---|---|
| `desde`, `hasta` | `AAAA-MM-DD`, sobre la fecha de emisión. |
| `tipo` | Número. |
| `ambiente` | `certificacion` o `produccion`. **Por defecto, el ambiente actual de la empresa**: así los documentos de certificación no se mezclan con los reales. |
| `limite` | 1 a 500 (100 por defecto). |
| `cursor` | El `siguienteCursor` de la página anterior. |

```json
{ "documentos": [ { "...": "mismos campos que el detalle" } ], "siguienteCursor": "cm..." }
```

`siguienteCursor` es `null` en la última página. Parámetros inválidos dan `400`.

### `GET /v1/empresas/:rut/documentos/:id/xml` y `.../pdf`

Descargan el XML firmado del DTE (`application/xml; charset=ISO-8859-1`) o el PDF (`application/pdf`; copia tributaria. La copia cedible solo se genera con `certificacion.ts muestras`, para la certificación). Dan `404` mientras el archivo no existe: el XML aparece al firmarse y el PDF al aceptarse el documento.

```bash
curl -sS -H "Authorization: Bearer $TOKEN" -o factura.pdf "$API/v1/empresas/<RUT_EMPRESA>/documentos/<ID>/pdf"
```

## Documentos recibidos

Son los DTE que tus proveedores te envían al buzón de intercambio ([configuracion.md](configuracion.md#microsoft-graph-correo-y-buzón-de-recepción)). El worker los lee cada 5 minutos, valida esquema, firma y timbre, responde el intercambio al emisor y los guarda.

Los montos son enteros exactos (pueden superar 2^53 en documentos ajenos; se serializan sin redondear). Sin `?ambiente=`, las listas devuelven **los dos ambientes**: un proveedor real recibido con la empresa aún en certificación es de producción y tiene plazo de reclamo.

### `GET /v1/empresas/:rut/recibidos`

Parámetros: `desde`, `hasta`, `estado` (`recibido`, `aceptado`, `reclamado`, `aceptado_tacito`, `rechazado_recepcion`), `ambiente`, `limite` (1 a 500) y `cursor`. Respuesta: `{ "recibidos": [...], "siguienteCursor": ... }`.

Cada elemento:

| Campo | Significa |
|---|---|
| `id`, `emisorRut`, `emisorRazonSocial`, `tipo`, `folio`, `fechaEmision`, `ambiente` | Identificación. |
| `montoNeto`, `montoExento`, `montoIva`, `montoTotal` | Montos (pueden ser `null`). |
| `estado`, `accionSii` | Estado local y acción registrada en el SII (`ACD`, `RCD`, `ERM`, `RFP`, `RFT`), o `null`. |
| `plazoVenceEl` | Fin del plazo de 8 días para reclamar (ISO), o `null` si aún no se conoce la fecha de recepción en el SII. |
| `firmaOk`, `tedOk` | La firma y el timbre son íntegros. **No prueban que el emisor sea quien dice**: el certificado y el CAF vienen dentro del documento. |
| `confirmadoSii` | El SII tiene registrado el documento. Esa es la señal de legitimidad. |
| `conflicto` | Otro correo trajo el mismo folio con datos distintos: uno de los dos es falso o está alterado. |

### `GET /v1/empresas/:rut/recibidos/:id`

El elemento anterior más `accionEl`, `fechaRecepcionSii` y `conflictos`.

### `GET /v1/empresas/:rut/recibidos/:id/xml`

El EnvioDTE completo tal como llegó.

### `POST /v1/empresas/:rut/recibidos/:id/accion`

Registra en el SII la aceptación o el reclamo del documento. Cuerpo:

```json
{ "accion": "ACD", "glosa": "texto opcional de hasta 500 caracteres" }
```

| `accion` | Efecto | Estado local |
|---|---|---|
| `ACD` | Acepta el contenido del documento. | `aceptado` |
| `ERM` | Otorga recibo de mercaderías o servicios. | `aceptado` |
| `RCD` | Reclama el contenido del documento. | `reclamado` |
| `RFP` | Reclama por falta parcial de mercaderías. | `reclamado` |
| `RFT` | Reclama por falta total de mercaderías. | `reclamado` |

La glosa no viaja al SII (la operación no tiene dónde): queda solo en la auditoría.

Respuestas:

| Código | Significa |
|---|---|
| `200` | `{ "estado": "aceptado", "accionSii": "ACD" }`. El SII la aceptó. |
| `409` | El documento ya tiene una acción registrada (se devuelve la guardada), o hay otra acción en curso sobre él (`"codigo": "EN_CURSO"`; reintenta en unos segundos). |
| `422` | `"codigo": "FUERA_DE_PLAZO"`: pasó el plazo de 8 días. O el SII dice que el documento no existe. |
| `502` | El SII respondió algo que no se pudo resolver; el estado local no cambió, queda en la auditoría y se alerta. |
| `503` | El SII no está disponible; reintenta más tarde. |

Una sola acción a la vez por documento. Si el plazo de 8 días vence sin acción y el historial del SII confirma que nadie actuó, el documento pasa a `aceptado_tacito` (lo decide el trabajo diario).

## Admin

Estas rutas exigen el token de un servicio llamado exactamente `admin` y con permiso sobre la empresa. Son de operación: **no las publiques en el proxy**. Todo lo que hacen se puede hacer también con los [scripts](operacion.md).

### `POST /admin/empresas/:rut/caf?ambiente=certificacion|produccion`

Carga un CAF. Cuerpo: el XML del CAF con `Content-Type: text/xml`. El parámetro `ambiente` es obligatorio.

```bash
curl -sS -X POST "$API/admin/empresas/<RUT_EMPRESA>/caf?ambiente=certificacion" \
  -H "Authorization: Bearer $TOKEN_ADMIN" -H "Content-Type: text/xml" \
  --data-binary @caf.xml
# {"cafId":"cm...","tipo":33,"ambiente":"certificacion","desde":1,"hasta":50,"foliosDisponibles":50}
```

`201` al cargarlo. `422` si el CAF no es válido (RUT distinto, tipo no permitido, llave que no corresponde, rango que se pisa). `404` si la empresa no está cargada. `403` si el servicio no es `admin`.

### `POST /admin/empresas/:rut/produccion`

Pasa la empresa a producción. Cuerpo: `{ "dryRun": true }` solo revisa y devuelve `{ "listo": bool, "faltas": [...] }`. Para aplicar: `{ "resolucionNumero": 80, "resolucionFecha": "2026-12-01" }`. Ver [operacion.md](operacion.md#6-paso-a-producción). `409` con la lista `faltas` si no está lista.

### `POST /admin/documentos/:id/reanudar`

Reanuda un documento en `error` que ya tiene folio. `202 { "id": "...", "estado": "firmado" | "en_cola" }`. `409` si no está en `error` o no tiene folio.

## Webhooks

Si el servicio se creó con `webhookUrl`, el sistema avisa con un `POST` JSON:

- Cabecera `content-type: application/json`.
- Cabecera `x-sii-firma: sha256=<hex>`: HMAC-SHA256 del **cuerpo exacto** (los bytes recibidos) con el secreto del servicio. Calcula el HMAC sobre el cuerpo crudo, no sobre el JSON reserializado, y compara en tiempo constante.
- Responde `2xx` para confirmar. Si no, se reintenta hasta 3 veces (esperas de 1 y 5 segundos). Si todos fallan, se alerta; tú igual puedes consultar la API.

Eventos:

```json
{ "tipo": "documento_actualizado", "documentoId": "cm...", "estado": "aceptado", "folio": 1 }
```

```json
{
  "tipo": "documento_recibido",
  "recibidoId": "cm...",
  "ambiente": "produccion",
  "emisorRut": "<RUT_PROVEEDOR>",
  "documentoTipo": 33,
  "folio": 4521,
  "montoTotal": 119000,
  "plazoVenceEl": "2026-12-20T12:00:00.000Z"
}
```

`documento_recibido` también se manda cuando falta poco para vencer el plazo de reclamo (con `plazoVenceEl` ya conocido). Un envío de prueba llega con `ambiente: "certificacion"`: **no lo trates como un documento real** (no registres una compra por él).

Los avisos pueden repetirse: procésalos de forma idempotente (por `documentoId` o `recibidoId`).
