# Configuración

Toda la configuración sale de variables de entorno. En desarrollo van en `.env` (copia de `.env.ejemplo`); en producción, en el archivo o gestor de secretos que uses. Se validan al arrancar con `src/config.ts`: si falta o es inválida alguna, el proceso no parte y el mensaje dice **qué campo**, nunca su valor.

Nunca commitees valores reales. `.env` y `.env.*` están en `.gitignore` (solo `.env.ejemplo` se versiona).

## Variables

| Variable | Obligatoria | Por defecto | Para qué |
|---|---|---|---|
| `DATABASE_URL` | Sí | | Cadena de conexión de PostgreSQL. En desarrollo: `postgresql://sii:sii@localhost:54330/sii`. |
| `LLAVE_MAESTRA` | Sí | | 32 bytes en base64. Cifra certificado, clave del certificado, CAF y secretos de webhook. Ver [abajo](#llave_maestra). |
| `PUERTO` | No | `3000` | Puerto de la API. |
| `R2_ENDPOINT` | Sí* | | Endpoint S3 del almacén. |
| `R2_ACCESS_KEY_ID` | Sí* | | Clave de acceso del almacén. |
| `R2_SECRET_ACCESS_KEY` | Sí* | | Secreto del almacén. |
| `R2_BUCKET` | No | `documentos-dte` | Nombre del bucket (privado). |
| `GRAPH_TENANT_ID` | No | | Id del inquilino (tenant) de Microsoft Entra. |
| `GRAPH_CLIENT_ID` | No | | Id de la aplicación registrada en Entra. |
| `GRAPH_CLIENT_SECRET` | No | | Secreto de cliente de esa aplicación. |
| `CORREO_REMITENTE` | Sí, en la práctica | `dte@ejemplo.cl` | Casilla desde la que se envían los correos (necesita `Mail.Send` sobre ella). |
| `BUZON_RECEPCION` | Sí, en la práctica | `dte@ejemplo.cl` | Buzón que se lee para recibir DTE de proveedores (necesita `Mail.Read` sobre él). |
| `BUZON_DESDE` | No | arranque del worker | Fecha ISO (`AAAA-MM-DD` o con hora) desde la que se lee el buzón **la primera vez**. |
| `CORREO_ALERTAS` | No | | Quién recibe las alertas. Varias casillas separadas por coma. |
| `CORREO_PRUEBAS` | **Sí, en la práctica** | `dte@ejemplo.cl` | Casilla que recibe, **solo en certificación**, el intercambio y el correo de contacto de cada documento. |
| `UMBRAL_FOLIOS` | No | `20` | Avisa cuando quedan menos de N folios de un tipo. |

\* Obligatorias para que el web y el worker arranquen: sin almacén S3 no parten.

### Defaults que debes cambiar

`CORREO_REMITENTE`, `BUZON_RECEPCION` y `CORREO_PRUEBAS` traen por defecto `dte@ejemplo.cl`, un dominio de ejemplo que no es tuyo. **Defínelas siempre** con casillas reales de tu organización. Si no defines `CORREO_PRUEBAS`, los correos que en certificación debían quedar contigo se mandarían a esa casilla de ejemplo y nadie los vería.

### `LLAVE_MAESTRA`

Es una llave de 32 bytes en base64 para AES-256-GCM. Se genera con:

```bash
openssl rand -base64 32
```

Qué protege:

- el certificado `.pfx` de la empresa y su clave,
- la llave privada de cada CAF,
- el secreto con que se firman los webhooks de cada servicio.

Qué tienes que saber:

- **No se puede regenerar.** Si la pierdes, hay que volver a cargar el certificado y los CAF (los folios ya usados no se recuperan) y recrear los servicios para obtener un secreto de webhook nuevo.
- **Si se filtra**, junto con una copia de la base, quien las tenga puede descifrar el certificado y las llaves de los CAF. Trátala como la clave del certificado.
- Guárdala en un gestor de secretos o en el archivo de entorno con permisos `600`, y haz una copia **separada** del respaldo de la base.
- Cambiarla no recifra lo ya guardado: no hay un script de rotación. Una rotación implica recargar empresa, CAF y servicios con la llave nueva.
- Los mensajes de error del sistema no incluyen valores de secretos.

### Almacén S3

El almacén guarda el XML y el PDF de cada documento emitido, el XML de cada documento recibido y los envíos de certificación. Las claves tienen la forma `emitidos/<rut>/<ambiente>/<tipo>/<folio>.xml`.

- El bucket debe ser **privado**. La API sirve los archivos a quien tenga un token válido; nada se publica por URL directa.
- Crea una credencial de acceso con permiso solo sobre ese bucket (leer y escribir objetos).
- El cliente se crea con región `auto` y el endpoint que indiques. Está probado con Cloudflare R2. Otros servicios compatibles con S3 (AWS S3, MinIO) deberían funcionar, pero quizá necesiten ajustar `src/almacen.ts` (región o estilo de ruta).
- El código asume una conservación de 6 años de los XML y PDF. Configura el bucket sin reglas de borrado automático antes de ese plazo y ten respaldo.

### Microsoft Graph (correo y buzón de recepción)

Se usa para tres cosas: enviar el PDF y el XML a los receptores, enviar las alertas, y leer el buzón donde llegan los DTE de los proveedores. Sin `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID` y `GRAPH_CLIENT_SECRET` el servicio arranca igual, pero no manda correos, no lee el buzón y las alertas solo quedan en el log.

Autentica con **client credentials** (sin usuario): la aplicación actúa por sí misma.

1. **Registra una aplicación** en Microsoft Entra ID. Crea un secreto de cliente. Anota el id de inquilino, el id de aplicación y el secreto, que van a `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID` y `GRAPH_CLIENT_SECRET`.
2. **Usa una casilla real** para `CORREO_REMITENTE` y `BUZON_RECEPCION`: un buzón de usuario o un **buzón compartido** (sin licencia alcanza). Un grupo de distribución no sirve: reenvía a sus miembros y no guarda correos, así que Graph no puede leerlo ni enviar desde él.
3. **Da permisos mínimos.** La aplicación necesita enviar desde el remitente (`Mail.Send`) y leer el buzón de recepción (`Mail.Read`), y **nada más**. Un permiso de aplicación de Graph concedido sin restricción vale para **todos los buzones del inquilino**. Hay dos formas de acotarlo a un solo buzón, a elección:
   - **Política de acceso de aplicación de Exchange (Application Access Policy).** En Entra concedes `Mail.Send` y `Mail.Read` de tipo *aplicación*, y en Exchange Online creas una política que limita la aplicación a un grupo de seguridad habilitado para correo que contenga solo ese buzón:
     ```powershell
     New-ApplicationAccessPolicy -AppId <GRAPH_CLIENT_ID> -PolicyScopeGroupId <grupo@tu-dominio> `
       -AccessRight RestrictAccess -Description "dte-chile solo su buzón"
     Test-ApplicationAccessPolicy -Identity <buzon@tu-dominio> -AppId <GRAPH_CLIENT_ID>   # debe dar Granted
     Test-ApplicationAccessPolicy -Identity <otro-buzon@tu-dominio> -AppId <GRAPH_CLIENT_ID>   # debe dar Denied
     ```
   - **RBAC for Applications de Exchange Online.** No concedes permisos de Graph en Entra: asignas a la aplicación los roles de aplicación de Exchange (`Application Mail.Send`, `Application Mail.Read`) con un ámbito de gestión que incluya solo ese buzón. Se comprueba con `Test-ServicePrincipalAuthorization`.
   
   Verifica siempre con **otro** buzón que el acceso queda denegado.
4. Si Exchange pide conectarse desde PowerShell y tu inquilino bloquea el inicio por código de dispositivo, conéctate con `Connect-ExchangeOnline -UserPrincipalName <administrador>` desde un equipo con PowerShell 7.
5. **Correo de intercambio.** El correo que el SII tiene registrado para la empresa (el que los proveedores usan para mandarte sus DTE) debe ser el mismo buzón que lees en `BUZON_RECEPCION`. Se carga también en el campo `correoIntercambio` de la empresa. Si no coincide, los proveedores no te envían los DTE a donde el sistema mira.
6. Si quieres que una persona vea también esos correos, usa una regla de reenvío de copia en Exchange, de modo que el original siga en el buzón que lee el sistema. No muevas ni borres correos de ese buzón por fuera: el sistema lo lee, pero **nunca** marca como leído, mueve ni borra un correo.

Límites a tener en cuenta:

- Exchange Online limita a unos 30 mensajes por minuto por casilla. El worker espacia 2 segundos los acuses de recibo de una misma vuelta y reintenta solo ante `429` o `5xx`.
- El buzón se lee cada 5 minutos. El plazo de reclamo de un DTE corre desde que el SII lo recibe, no desde que llega a tu casilla.

#### `BUZON_DESDE`

La primera vez que el worker lee el buzón, por defecto empieza desde su propio arranque: no responde a un mes de historia. Con `BUZON_DESDE=2026-12-07` (por ejemplo) empieza desde esa fecha. **Solo vale mientras no haya correos revisados**; después la ventana la fija el último correo revisado y la variable no hace nada. Defínela explícitamente al activar la recepción en producción: sin ella, un reinicio del worker antes del primer correo revisado mueve el piso.

#### `CORREO_PRUEBAS`

En certificación, el directorio del SII lista casillas de empresas reales. Un documento de prueba **nunca** debe llegarles. Por eso, con la empresa en certificación, el XML de intercambio y el correo de contacto de cada documento van **solo** a `CORREO_PRUEBAS` (y queda anotado en el detalle del documento). En producción esa variable no se usa.

### Alertas

Cada alerta se escribe en el log (stderr) y, si Graph y `CORREO_ALERTAS` están configurados, se manda por correo con el asunto `[dte-chile] <asunto>`. Una alerta que falla al enviarse no tumba el trabajo que la generó.

Las alertas no llevan secretos. Estas son las que existen:

| Alerta | Cuándo |
|---|---|
| Folios bajos | Quedan menos de `UMBRAL_FOLIOS` folios de un tipo, o se agotaron. Una vez por documento. |
| Certificado por vencer / vencido | Faltan 30 días o menos, o ya venció. Corre una vez al día (12:00 UTC). |
| SII sin respuesta | Un documento lleva más de 6 horas sin poder enviarse. |
| Envío en proceso por más de 24 horas | El SII no resuelve un envío. |
| Envío rechazado por el SII | Rechazo del sobre (esquema, firma, carátula) o del documento. |
| Documento no se pudo armar | Datos que el XSD o el timbre no admiten. |
| Documento en revisión | El SII devolvió un estado que el sistema no sabe interpretar. Pide mirada humana. |
| Webhook sin respuesta | El servicio no contestó tras 3 intentos. |
| Directorio de intercambio | No se pudo actualizar, o el archivo del SII trae muchos menos contribuyentes de los que había guardados (se deja el directorio como estaba). |
| Buzón de recepción | Permiso o política mal puestos, o Graph sin responder por más de una hora. |
| Correo del buzón no procesado | Un correo con XML que no se pudo procesar. |
| Plazos de reclamo | A 2 días del vencimiento; documento que el SII no registra tras 3 días; eventos desconocidos. |

### Webhooks (opcional)

Cada servicio puede registrar una `webhookUrl` al crearlo ([operacion.md](operacion.md)). El sistema avisa con un `POST` JSON y la cabecera `x-sii-firma: sha256=<hmac>`, donde el HMAC-SHA256 se calcula sobre el cuerpo exacto con el secreto del servicio. Hay hasta 3 intentos, con esperas de 1 y 5 segundos. Si todos fallan, se alerta; el servicio igual puede consultar el estado por la API. Detalle en [api.md](api.md#webhooks).

## Trabajos programados del worker

| Trabajo | Frecuencia |
|---|---|
| `recoger-pendientes` | Cada minuto: retoma documentos que quedaron a medias. |
| `leer-buzon` | Cada 5 minutos. |
| `sincronizar-directorio` | Diario, 11:00 UTC. |
| `vigilar-certificado` | Diario, 12:00 UTC. |
| `vigilar-plazos` | Diario, 12:00 UTC. |

Además, `emitir`, `seguir` y `entregar` se encolan por documento.
