# Seguridad

Este servicio guarda el certificado digital de una empresa, las llaves privadas de sus CAF y los documentos tributarios que emite. Con eso se pueden firmar documentos a nombre de la empresa. Trátalo como tal.

Para reportar una vulnerabilidad, mira [SECURITY.md](../SECURITY.md).

## Modelo de amenazas, en corto

- La API es **interna**: la llaman otros sistemas de confianza con un token de servicio. No está diseñada para recibir tráfico de internet.
- Lo valioso es: el `.pfx` y su clave, las llaves privadas de los CAF, la `LLAVE_MAESTRA` que las cifra y los tokens de servicio.
- Si alguien obtiene la base de datos **y** la `LLAVE_MAESTRA`, puede firmar como la empresa. Una sola de las dos no basta.

## Qué se protege y cómo

| Dato | Cómo se guarda |
|---|---|
| Certificado `.pfx` y su clave | Cifrados con AES-256-GCM (`LLAVE_MAESTRA`) en la base. Nunca en disco en claro. |
| Llave privada de cada CAF | Cifrada igual. El XML del CAF también. |
| Token de un servicio | Solo su hash SHA-256. Se muestra una vez al crearlo. La comparación es en tiempo constante. |
| Secreto de webhook | Cifrado con `LLAVE_MAESTRA`. Se abre solo para firmar un envío. |
| XML y PDF emitidos | En un almacén S3 **privado**. Se sirven por la API a quien tenga un token con permiso sobre la empresa. |
| Credenciales de Graph y del almacén | En variables de entorno, fuera del repo. |

El cifrado usa un IV aleatorio por cada valor y autentica el contenido: cualquier alteración o una llave equivocada falla con un mensaje fijo, sin revelar nada.

## Reglas que no se rompen

1. **Nunca** commitear, loguear, pegar en un issue ni mostrar en pantalla: el `.pfx`, su clave, la `LLAVE_MAESTRA`, la llave privada de un CAF, tokens, secretos de webhook ni credenciales de Graph o del almacén.
2. **Nunca** subir al repo un certificado, un CAF, un XML ni un PDF reales, ni siquiera como dato de prueba. Las pruebas generan los suyos en memoria.
3. **Nunca** reutilizar un folio ni emitir sin clave de idempotencia.
4. **Nunca** usar ni guardar la clave tributaria del SII. La autenticación es con el certificado.
5. Desarrollo y pruebas, **siempre** contra el ambiente de certificación (`maullin.sii.cl`). Producción solo con la empresa en producción, resolución vigente y CAF de producción.
6. **Nunca** exponer `/admin` a internet.
7. Los errores no llevan secretos. Si agregas un mensaje de error o un log, comprueba que no pueda incluir un valor sensible (un `.pfx`, una llave, el cuerpo de una solicitud). Los errores inesperados responden `500 {"error":"error interno"}` y solo registran tipo, código, ruta y las primeras líneas de la pila, nunca el mensaje, el cuerpo, la consulta ni las cabeceras.
8. `detalleEstado` de un documento lo devuelve la API: no pongas ahí texto interno ni datos sensibles.

## Autenticación y permisos

- Toda ruta `/v1` y `/admin` exige `Authorization: Bearer <token>`. Sin él, `401`.
- Un servicio solo puede operar los RUT que se le asignaron al crearlo (`403` si no).
- Cargar CAF, pasar a producción y reanudar documentos exigen un servicio llamado exactamente `admin`.
- Las acciones relevantes quedan en la tabla `Auditoria` (CAF cargado, emisión solicitada, paso a producción, documento reanudado, acciones sobre recibidos), con el servicio que las hizo.
- Los tokens no caducan. Para revocar uno, mira [operacion.md](operacion.md#4-crear-credenciales-de-servicio).

## Documentos recibidos: la firma no prueba quién es

Para un DTE de un proveedor, la firma y el timbre prueban **integridad**, no **autenticidad**: el certificado y el CAF vienen dentro del propio documento, así que cualquiera puede fabricar un DTE con firma y timbre perfectos. La señal de legitimidad es que **el SII lo tenga registrado** (`confirmadoSii`). Si pasan días sin que el SII lo registre, el sistema avisa y **nunca** lo da por aceptado.

Si dos correos traen el mismo folio con datos distintos, el documento queda marcado con `conflicto`: uno de los dos es falso o está alterado.

Quien consuma la API no debe contabilizar un recibido con `confirmadoSii: false` ni con `conflicto: true`, ni uno de `certificacion`.

El buzón se lee en **solo lectura**: el código no marca como leído, no mueve ni borra correos. Los XML que llegan se acotan en tamaño y cantidad por correo.

## Microsoft Graph: mínimo privilegio

Los permisos de aplicación de Graph valen para todos los buzones del inquilino salvo que los acotes. Restringe la aplicación a **un solo buzón** (política de acceso de aplicación o RBAC for Applications de Exchange Online) y comprueba con otro buzón que queda denegado. Detalle en [configuracion.md](configuracion.md#microsoft-graph-correo-y-buzón-de-recepción).

## Red

- Pon la API detrás de un proxy inverso con HTTPS y limita el acceso por red (IP, red privada o VPN).
- El contenedor de producción corre con un usuario sin privilegios.
- La base de desarrollo del `docker-compose.yml` escucha solo en `127.0.0.1`. La de producción no debe publicarse a internet.
- Un PostgreSQL expuesto con credenciales débiles es el camino más corto para perderlo todo: no publiques su puerto.

## Respaldos

- Respalda la base. Contiene folios usados, documentos, CAF cifrados y el certificado cifrado.
- Guarda la `LLAVE_MAESTRA` **aparte** de ese respaldo, y también respaldada. Sin ella, el respaldo no se descifra; con ella y el respaldo juntos en el mismo lugar, el cifrado no sirve de nada.
- Respalda el almacén S3 o actívale versionado: el código asume 6 años de conservación de XML y PDF.

## Si algo se filtra

| Qué | Qué hacer |
|---|---|
| El `.pfx` o su clave | Revoca el certificado con la certificadora, emite uno nuevo y cárgalo ([operacion.md](operacion.md#1-cargar-la-empresa-y-su-certificado)). Revisa la auditoría y los envíos recientes en el SII. |
| La llave privada de un CAF | Quien la tiene puede timbrar documentos con esos folios. Deja de usar el rango, consulta al SII cómo invalidarlo y pide folios nuevos. |
| La `LLAVE_MAESTRA` (con acceso a la base) | Trátalo como filtración del certificado y de todos los CAF: reemplaza todo y genera una llave nueva. |
| Un token de servicio | Crea otro servicio y retira el comprometido. |
| El secreto de un webhook | Crea el servicio de nuevo para obtener uno nuevo. |
| Credenciales de Graph o del almacén | Gíralas en el proveedor y actualiza el entorno. |

En todos los casos: no pegues el valor filtrado en ningún chat o issue para «consultarlo».

## Dependencias

Las dependencias están fijadas en `pnpm-lock.yaml` y la imagen instala con `--frozen-lockfile`. Revisa los avisos de seguridad de GitHub (Dependabot) y actualiza con pruebas.
