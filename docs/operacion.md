# Operación

Tareas de quien administra el servicio: cargar la empresa, los folios y las credenciales; reanudar un documento; revisar el certificado; pasar a producción. La certificación del SII tiene su propia guía: [certificacion.md](certificacion.md).

## Cómo correr los scripts

Los scripts de `scripts/` manejan secretos (certificado, clave, CAF). Corren **donde corre el servicio**, no en un computador cualquiera: el certificado y la llave maestra no deben salir del servidor.

- **En desarrollo**: `pnpm tsx scripts/<script>.ts <argumentos>`.
- **En un contenedor**: `docker compose exec <servicio> node --import tsx scripts/<script>.ts <argumentos>` (la imagen no usa `pnpm` en tiempo de ejecución). Los scripts necesitan `DATABASE_URL` y `LLAVE_MAESTRA` en el entorno del contenedor.

Los ejemplos de este documento usan la forma corta `node --import tsx scripts/...`. En desarrollo, reemplázala por `pnpm tsx scripts/...`.

Lo que se copia al contenedor para cargarlo (un `.pfx`, un CAF) se **borra después**. No lo dejes en el repo ni en un directorio versionado.

## 1. Cargar la empresa y su certificado

Prepara un `datos.json` (fuera del repo) con los datos del emisor tal como figuran en el SII:

```json
{
  "rut": "<RUT_EMPRESA>",
  "razonSocial": "Empresa de Ejemplo SpA",
  "giro": "Servicios de ejemplo",
  "acteco": [620200],
  "direccion": "Calle Falsa 123",
  "comuna": "Santiago",
  "ciudad": "Santiago",
  "correoIntercambio": "dte@ejemplo.cl",
  "resolucionNumero": 0,
  "resolucionFecha": "2026-01-15"
}
```

- `acteco`: de 1 a 4 códigos de actividad económica.
- `correoIntercambio`: el buzón donde recibes los DTE de proveedores. Debe ser el que el SII tiene registrado para tu empresa y el mismo que lee `BUZON_RECEPCION` ([configuracion.md](configuracion.md)).
- `resolucionNumero` y `resolucionFecha`: la resolución con que el SII te autoriza en el ambiente actual. En certificación el número de resolución es `0`; la fecha es la que corresponde a tu autorización para certificar. Verifícalo con la documentación que el SII te entregó. Una empresa nueva debe traerlos; al **actualizar** una existente (por ejemplo, al renovar el certificado) son opcionales y, si faltan, se conservan los actuales.
- `ambiente` es opcional: una empresa nueva parte en `certificacion`. **No pongas `produccion` aquí**; el paso a producción tiene su propio procedimiento (más abajo).

Carga la empresa con su `.pfx`:

```bash
node --import tsx scripts/cargar-empresa.ts datos.json /ruta/al/certificado.pfx
```

El script pide la clave del `.pfx` sin mostrarla (si no hay terminal, la lee de la entrada estándar). Falla antes de guardar si la clave no abre el archivo o si el certificado ya venció. Guarda el `.pfx` y su clave **cifrados** con `LLAVE_MAESTRA`. Para renovar el certificado, vuelve a correrlo con el nuevo `.pfx`.

Requisitos del certificado:

- Es un certificado digital de persona emitido por una certificadora acreditada, cuyo titular está autorizado en el SII para firmar por la empresa.
- Debe traer el RUT del titular (en el campo `serialNumber` del sujeto o en `subjectAltName`).
- Si el `.pfx` lo exportaste desde el llavero de macOS, el sistema lo lee igual (usa `node-forge`, no el TLS de Node; ver [certificacion.md](certificacion.md#errores-conocidos-del-sii-y-cómo-se-resolvieron)).

## 2. Revisar el certificado

```bash
node --import tsx scripts/revisar-certificado.ts /ruta/al/certificado.pfx
```

Imprime titular, RUT y fecha de vencimiento, y avisa si vence en 30 días o menos. Nunca imprime la clave ni el contenido.

Para comprobar que el SII reconoce el certificado en certificación (semilla y token):

```bash
node --import tsx scripts/probar-token.ts /ruta/al/certificado.pfx
```

Imprime solo la **cantidad** de caracteres del token, nunca el token. Si falla, muestra el error exacto del SII.

Una vez cargada la empresa, el worker revisa a diario el vencimiento y avisa a 30 días o menos. Renovar es repetir el paso 1 con el `.pfx` nuevo.

## 3. Cargar CAF (folios)

Un CAF es el archivo XML con que el SII te autoriza un rango de folios de **un tipo de documento**, e incluye la llave privada con la que se firma el timbre de cada documento.

### De dónde se piden

En el sitio del SII, con tu certificado, en la opción de **«Timbraje electrónico»** (solicitud de folios) de factura electrónica. Hay una para el ambiente de certificación y otra para el de producción: los CAF **no** se comparten. Pide uno por cada tipo que vayas a emitir (33, 34, 46, 56 y 61). Los menús del SII cambian con el tiempo: busca esos nombres.

El SII limita cuántos folios entrega por solicitud, y en certificación el límite es bajo. Si necesitas más folios de un tipo, pide varios CAF y cárgalos todos: el sistema suma los rangos. Para la simulación de la certificación, pide CAF con holgura **antes** de empezar (ver [certificacion.md](certificacion.md)).

### Cómo cargarlo

El ambiente es obligatorio: el CAF no lo declara y un CAF solo sirve para documentos de su ambiente. El mismo rango puede cargarse una vez por ambiente.

```bash
node --import tsx scripts/cargar-caf.ts <RUT_EMPRESA> certificacion /ruta/al/caf.xml
# dentro de un contenedor, sin dejar el archivo dentro:
docker compose exec -T worker node --import tsx scripts/cargar-caf.ts <RUT_EMPRESA> certificacion /dev/stdin < caf.xml
```

Es equivalente a `POST /admin/empresas/:rut/caf?ambiente=certificacion` con el XML en el cuerpo y el token del servicio `admin` ([api.md](api.md#admin)).

El sistema rechaza el CAF si:

- es de otro RUT que la empresa, o de un tipo que no sea 33, 34, 46, 56 o 61;
- su llave privada no corresponde a la pública;
- su rango se pisa con otro ya cargado en el mismo ambiente.

La llave privada se guarda cifrada y nunca se muestra. Cuando quedan menos de `UMBRAL_FOLIOS` folios de un tipo, llega una alerta.

**Un folio usado no se puede reutilizar, ni siquiera si el documento falló.** Por eso el sistema lo asigna al documento en la misma transacción en que lo reserva.

## 4. Crear credenciales de servicio

Quien llama a la API es un **servicio**: un nombre, los RUT de empresa que puede operar y, opcionalmente, una URL de webhook.

```bash
node --import tsx scripts/crear-servicio.ts mi-erp <RUT_EMPRESA> https://erp.ejemplo.cl/hooks/dte
```

El segundo argumento admite varios RUT separados por coma. El tercero (webhook) es opcional.

El script imprime el **token una sola vez** (y el secreto del webhook, si hay URL). Guárdalos de inmediato: en la base solo queda el hash del token y el secreto cifrado. Si se pierden, crea otro servicio.

Nombres con significado especial:

- **`admin`**: los únicos que pueden cargar CAF, pasar a producción y reanudar documentos por la API. Crea un servicio `admin` solo si necesitas operar por HTTP; con los scripts no hace falta.
- **`certificacion`**: reservado para el uso interno del script de certificación. No lo uses.

Un servicio solo opera las empresas que se le asignaron al crearlo. La clave de idempotencia es única **por servicio y empresa**: dos servicios distintos pueden usar la misma clave sin chocar.

No hay un comando para revocar un servicio, y los tokens no caducan solos. La salida de emergencia es vaciar la lista `empresas` de ese servicio directamente en la base (sin empresas, todas sus llamadas dan 403) y crear otro servicio con un token nuevo.

## 5. Reanudar un documento

Un documento termina en estado `error` cuando algo se repitió sin éxito (SII caído por horas, un defecto que ya corregiste, un certificado vencido que ya renovaste). Si **ya tiene folio**, se puede reanudar: reutiliza su folio y su XML (no reserva otro) y vuelve a la cola.

```bash
node --import tsx scripts/reanudar-documento.ts <documentoId>
```

o `POST /admin/documentos/:id/reanudar` con el token del servicio `admin`. Es una decisión operativa: úsala cuando la causa ya está resuelta. Si el documento no tiene folio, no hay nada que reanudar: emítelo de nuevo con otra `Idempotency-Key`. Un documento en `revision` (el SII devolvió un estado que el sistema no sabe interpretar) requiere mirarlo en el SII antes de decidir.

Cada reanudación queda en la tabla `Auditoria`.

### Reprocesar un correo del buzón en error

Cada correo del buzón de recepción que el worker revisa deja una fila en `CorreoProcesado` con su resultado (`procesado`, `sin_envio`, `error`...). Si falla algo propio al procesarlo (almacén, base, envío del acuse), el correo queda en `error`, sale una alerta y **no se reintenta solo**. Cuando la causa ya esté resuelta, borra su fila de `CorreoProcesado` y la siguiente vuelta (cada 5 minutos) lo procesa de nuevo. Es seguro: el documento recibido no se duplica. Un fallo pasajero de Graph (429, 5xx, corte de red) no deja el correo en `error`: la vuelta se corta y se reintenta sola.

## 6. Paso a producción

Se hace **una sola vez** por empresa, cuando el SII ya autorizó a la empresa como emisor ([certificacion.md](certificacion.md)). Cambia el ambiente de la empresa a `produccion`, guarda la resolución de producción y deja una fila en `Auditoria`. **No hay vuelta atrás automática.** Desde ese momento, todo documento nuevo es real.

Antes:

1. **Resolución de producción**: el número y la fecha que el SII te entrega al terminar la certificación.
2. **CAF de producción** de los cinco tipos (33, 34, 46, 56 y 61), con folios de sobra, cargados con ambiente `produccion` (paso 3). Si ya emitías con otro sistema, el rango debe ser distinto del que usaste.
3. **Correo de intercambio** registrado en el SII para la empresa. Debe ser el buzón que lees. Sin esto, los DTE de tus proveedores no llegan a donde el sistema mira.
4. **Fecha de corte** si reemplazas otro sistema de facturación: dos sistemas emitiendo a la vez confunde al SII y a los receptores. Pasa a producción justo antes del corte, no antes.
5. Ningún documento de certificación en curso, y el certificado con más de 30 días de vigencia.

Primero revisa, sin cambiar nada:

```bash
node --import tsx scripts/pasar-a-produccion.ts <RUT_EMPRESA> --resolucion-numero <n> --resolucion-fecha AAAA-MM-DD
```

El script comprueba CAF de producción de los cinco tipos, el margen del certificado, que no queden documentos de certificación sin terminar y que el SII entregue un token en producción con el certificado de la empresa (no sube ni emite nada). Si falta algo, lo lista.

Cuando todo pase, repite con `--aplicar`:

```bash
node --import tsx scripts/pasar-a-produccion.ts <RUT_EMPRESA> --resolucion-numero <n> --resolucion-fecha AAAA-MM-DD --aplicar
```

Hace lo mismo `POST /admin/empresas/:rut/produccion` (con `"dryRun": true` solo revisa).

Qué cambia y qué no:

- Los documentos nuevos salen por el host de producción del SII con CAF de producción.
- Los documentos que ya existían **conservan su ambiente** (se fija al crearlos). Uno de certificación que se reanude sigue yendo a certificación.
- Las listas de la API (`GET .../documentos`) muestran por defecto solo el ambiente actual de la empresa.
- Desde ahí el correo de intercambio y el de contacto salen a los receptores reales.

Después del paso, haz una primera emisión de bajo riesgo y comprueba que el SII la acepta y que el correo llega.

## 7. Qué nunca hacer

- **No loguees ni pegues** el `.pfx`, su clave, la `LLAVE_MAESTRA` ni la llave privada de un CAF: ni en issues, ni en chats, ni en capturas, ni en el historial de la terminal. Si el valor fue visible, trátalo como filtrado y reemplázalo.
- **No reutilices folios.** Ni un folio de un documento fallido, ni un rango entre dos bases de datos, ni dos sistemas sobre el mismo CAF. Un folio duplicado es un documento inválido para el SII.
- **No emitas sin `Idempotency-Key`.** La API la exige.
- **No uses la clave tributaria del SII.** Este sistema autentica con el certificado digital. Nada de lo que hace requiere la clave y no debe guardarse aquí.
- **No desarrolles ni pruebes contra producción.** Todo desarrollo y toda prueba van contra certificación (`maullin.sii.cl`). Producción (`palena.sii.cl`) solo con la empresa pasada a producción, resolución vigente y CAF de producción.
- **No edites a mano la base** para cambiar estados, folios o ambiente, salvo un procedimiento documentado. Todo lo que pasa queda en `Auditoria` si lo haces por la API o los scripts.
- **No subas CAF, certificados, XML ni PDF reales al repositorio** (tampoco como fixture de prueba). Ver [seguridad.md](seguridad.md).
- **No expongas `/admin`** a internet.

## Certificación y Microsoft Graph

- Certificación del SII (set de pruebas, simulación, intercambio, muestras impresas): [certificacion.md](certificacion.md).
- Correo, buzón de recepción y permisos de Microsoft Graph (incluido el acceso acotado a un solo buzón): [configuracion.md](configuracion.md#microsoft-graph-correo-y-buzón-de-recepción).

## Rutinas

| Cuándo | Qué mirar |
|---|---|
| A diario | Alertas. `GET /salud`: `certificadoVenceEnDias`. Documentos en `error` o `revision`. |
| Al cargar folios | Que `foliosDisponibles` de cada tipo supere el umbral. |
| Cada semana | Que el buzón de recepción se lea (alerta de buzón) y que no haya DTE recibidos con plazo de reclamo próximo. |
| 60 días antes del vencimiento del certificado | Renovarlo y volver a correr `cargar-empresa.ts`. |
| Siempre | Respaldo de la base y copia aparte de `LLAVE_MAESTRA`. |
