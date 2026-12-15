# dte-chile

Servicio para emitir Documentos Tributarios Electrónicos (DTE) ante el SII de Chile con software propio.

Es una API interna: la llaman otros sistemas (un ERP, un sistema de ventas, un backoffice) con credenciales de servicio. No trae pantallas.

> **Aviso legal.** Este es un proyecto independiente. No tiene relación con el Servicio de Impuestos Internos (SII) ni está avalado por él. Lee el [aviso legal](#aviso-legal) antes de usarlo.

## Qué hace

- Emite los tipos **33** (factura electrónica), **34** (factura no afecta o exenta), **46** (factura de compra), **56** (nota de débito) y **61** (nota de crédito).
- Reserva folios de los archivos CAF, con idempotencia: una misma `Idempotency-Key` nunca emite dos documentos ni quema dos folios.
- Arma el XML, lo valida contra los XSD oficiales, genera el timbre (TED) y firma con el certificado digital de la empresa.
- Sube el envío al SII y sigue su estado hasta que es final (aceptado, aceptado con reparos, rechazado).
- Genera el PDF con timbre PDF417 (copia tributaria) y lo entrega por correo. La copia cedible se genera para las muestras impresas de la certificación.
- Manda el XML de intercambio al correo que el receptor tiene registrado en el directorio del SII.
- Recibe DTE de proveedores desde un buzón de Microsoft 365 (Microsoft Graph), responde el intercambio (acuse de recibo, resultado comercial y recibo de mercaderías) y permite aceptar o reclamar el documento ante el SII.
- Vigila los plazos de reclamo (8 días), los folios que quedan y el vencimiento del certificado, y avisa por correo.
- Guarda XML y PDF en un almacén compatible con S3 (Cloudflare R2 u otro).
- Trae un script que automatiza la certificación del SII: set de pruebas, simulación, intercambio y muestras impresas. Ver [docs/certificacion.md](docs/certificacion.md).

## Qué NO hace

- No emite boletas (39/41), guías de despacho (52) ni documentos de exportación.
- No lee el Registro de Compras y Ventas (RCV) ni ninguna otra parte del portal web del SII.
- No usa la clave tributaria: autentica con el certificado digital de la empresa y nada más.
- No entrega un libro contable ni declara impuestos (F29, renta).
- No trae interfaz de usuario.

## Arquitectura

```
 sistema cliente ──HTTP──▶  web (Fastify)  ──┐
                                             ├──▶ PostgreSQL (datos + cola pg-boss)
                            worker (pg-boss) ┘
                                 │   │   │
                                 │   │   └──▶ almacén S3 (XML, PDF)
                                 │   └──────▶ Microsoft Graph (correo, buzón de recepción)
                                 └──────────▶ SII (maullin en certificación, palena en producción)
```

- **web** (`src/web.ts`): recibe las solicitudes, valida, guarda el documento y encola el trabajo. Responde `202`.
- **worker** (`src/worker.ts`): ejecuta los trabajos (emitir, seguir el estado, entregar, leer el buzón, vigilar plazos y certificado, sincronizar el directorio). Un solo worker con concurrencia 1.
- **PostgreSQL**: guarda empresas, CAF, documentos, envíos, recibidos y auditoría. También es la cola (pg-boss).
- **Almacén S3**: guarda el XML y el PDF de cada documento.

Certificado, clave del certificado, llaves privadas de los CAF y secretos de webhook se guardan **cifrados** en la base (AES-256-GCM con `LLAVE_MAESTRA`).

## Requisitos

- Node.js 22 (ver `.nvmrc`) y pnpm 10 (`corepack enable`).
- PostgreSQL 16 (`docker compose` trae uno para desarrollo).
- `xmllint` (paquete `libxml2-utils` en Debian y Ubuntu; ya viene en macOS). Valida cada documento contra los XSD del SII antes de firmarlo: sin él no se puede emitir.
- Un almacén compatible con S3 y, para correo y recepción, una app de Microsoft Entra con Microsoft Graph. Ver [docs/configuracion.md](docs/configuracion.md).
- Para emitir de verdad: un certificado digital de persona (archivo `.pfx`) cuyo titular esté autorizado en el SII para la empresa, y los archivos CAF de cada tipo.

## Inicio rápido (desarrollo)

```bash
nvm use                      # toma la versión de .nvmrc (22)
corepack enable
pnpm install
cp .env.ejemplo .env         # completa LLAVE_MAESTRA: openssl rand -base64 32
docker compose up -d db      # PostgreSQL de desarrollo en 127.0.0.1:54330
pnpm db:generate             # genera el cliente de Prisma (src/generated)
pnpm db:deploy               # aplica las migraciones

pnpm dev                     # API en http://localhost:3000
pnpm worker                  # en otra terminal: procesa los trabajos
pnpm test                    # pruebas (usan la base de docker compose)
```

Todo el desarrollo se hace contra el **ambiente de certificación** del SII (`maullin.sii.cl`). Nunca contra producción. Detalles en [docs/instalacion.md](docs/instalacion.md).

## Documentación

| Documento | Para qué |
|---|---|
| [docs/instalacion.md](docs/instalacion.md) | Desarrollo local y despliegue con Docker. |
| [docs/configuracion.md](docs/configuracion.md) | Cada variable de entorno, almacén S3, Microsoft Graph, alertas. |
| [docs/operacion.md](docs/operacion.md) | Cargar la empresa, los CAF y las credenciales; reanudar documentos; paso a producción. |
| [docs/api.md](docs/api.md) | Rutas, autenticación, cuerpos y ejemplos con `curl`. |
| [docs/certificacion.md](docs/certificacion.md) | Guía paso a paso de la certificación del SII como emisor con software propio, y los errores conocidos. |
| [docs/seguridad.md](docs/seguridad.md) | Qué se protege, cómo, y las reglas que no se rompen. |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Cómo colaborar. |
| [SECURITY.md](SECURITY.md) | Cómo reportar una vulnerabilidad. |
| [AGENTS.md](AGENTS.md) | Guía para agentes de IA que trabajen en el repo. |
| [esquemas/LEEME.md](esquemas/LEEME.md) | De dónde salen los XSD del SII. |

## Estado honesto

Desarrollado por una empresa chilena que lo usa como su software propio de facturación. En diciembre de 2026 esa empresa completó con este código la certificación del SII: aprobó el set de pruebas, la simulación, el intercambio y las muestras impresas, y su representante legal hizo la declaración de cumplimiento. Recién está empezando a emitir en producción.

Eso significa que el camino de certificación está probado de punta a punta contra el SII real y el de producción tiene todavía poco uso. Hay constantes y comportamientos marcados `VERIFICAR` en el código: son supuestos que el SII no documenta y que solo se pueden confirmar con tráfico real.

## Aviso legal

- Este proyecto es **independiente**. No tiene relación con el SII ni está avalado por él.
- El SII autoriza a cada **contribuyente** como emisor de DTE, no a un software. Por eso **este software no está, ni puede estar, «certificado» ni «autorizado» por el SII**, y nadie debe presentarlo así.
- Cada empresa que lo use debe hacer su propia certificación con su RUT, su certificado digital y su representante legal, y responde por los documentos que emite.
- Se entrega **sin garantía** de ningún tipo. Revisa el código, pruébalo en certificación y valida con un contador antes de emitir documentos reales.
- Los esquemas XSD de [esquemas/](esquemas/LEEME.md) los publica el SII; los derechos sobre ellos son del SII.

## Licencia

MIT. Ver [`LICENSE`](LICENSE). Se entrega sin garantía: cada empresa responde por los documentos que emite.
