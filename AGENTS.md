# Guía para agentes de IA

Este archivo es para agentes de IA (y personas) que trabajan en el repo `dte-chile`. Lee también el [README](README.md) y [CONTRIBUTING.md](CONTRIBUTING.md).

Responde y documenta en **español de Chile**. Los comentarios del código explican el porqué.

## Qué es

Servicio Node 22 + TypeScript (ESM) + Fastify + Prisma/PostgreSQL + pg-boss, en dos procesos (web y worker), que emite DTE ante el SII de Chile: tipos 33, 34, 46, 56 y 61. No hace boletas, guías, exportación ni lee el RCV ni el portal web del SII.

## Dónde está cada cosa

| Ruta | Qué hay |
|---|---|
| `src/web.ts`, `src/worker.ts` | Puntos de entrada de los dos procesos. |
| `src/servidor.ts` | Construye el servidor Fastify (manejador de errores, `/salud`, rutas). |
| `src/config.ts` | Variables de entorno validadas con zod. |
| `src/rutas/` | `documentos.ts` (emitir y consultar), `recibidos.ts`, `admin.ts`, `auth.ts`. |
| `src/emision/` | Folios y CAF (`folios.ts`), montos, validación, solicitud, reanudar, claves del almacén. |
| `src/sii/` | Todo lo del SII: XML del DTE (`dte.ts`), timbre (`ted.ts`), CAF (`caf.ts`), firma (`firma.ts`), sobre y subida (`envio.ts`), autenticación, estado, directorio, reclamos, validación XSD. |
| `src/recepcion/` | Lectura de envíos ajenos, respuestas de intercambio, acciones y plazos. |
| `src/correo/` | Microsoft Graph: enviar y leer el buzón. |
| `src/trabajos/` | Trabajos del worker (`registro.ts` los conecta y los programa). |
| `src/certificacion/` | Lógica de la certificación del SII (set, lote, intercambio, libros). |
| `src/pdf/` | PDF con timbre PDF417 y copia cedible. |
| `src/notificaciones/` | Alertas por correo y webhooks. |
| `src/seguridad/cifrado.ts` | AES-256-GCM con la llave maestra. |
| `src/empresas.ts`, `src/empresas/produccion.ts` | Cargar empresa; paso a producción. |
| `src/generated/` | Cliente de Prisma generado. **No se commitea ni se edita.** |
| `scripts/` | Operación: cargar empresa y CAF, crear servicio, reanudar, paso a producción, certificación. |
| `prisma/` | Esquema y migraciones. |
| `esquemas/` | XSD oficiales del SII. |
| `tests/` | Pruebas; la estructura replica la de `src/`. `tests/ayudas/` tiene los generadores de certificados y CAF de prueba. |
| `docs/` | Documentación: [instalacion](docs/instalacion.md), [configuracion](docs/configuracion.md), [operacion](docs/operacion.md), [api](docs/api.md), [certificacion](docs/certificacion.md), [seguridad](docs/seguridad.md). |

## Comandos

```bash
nvm use                        # Node 22
pnpm install
docker compose up -d db        # PostgreSQL de desarrollo, 127.0.0.1:54330
pnpm db:generate               # cliente de Prisma
pnpm db:deploy                 # migraciones
pnpm dev                       # API
pnpm worker                    # trabajos
pnpm typecheck && pnpm test && pnpm lint
```

Las pruebas usan la base de `docker-compose.yml` (o `DATABASE_URL`) y **vacían** sus tablas. Necesitan `xmllint`.

## Reglas duras

1. **Secretos**: nunca leas en voz alta, imprimas, loguees ni commitees un `.pfx`, su clave, `LLAVE_MAESTRA`, la llave privada de un CAF, tokens ni credenciales. Si necesitas ver la forma de un dato, imprime su largo o sus nombres de campo, no su valor. Nunca pegues un valor sensible en un mensaje, un issue o un archivo.
2. **Datos reales fuera del repo**: ningún certificado, CAF, XML o PDF reales, ni RUT, trackId o números de set reales, en código, pruebas, docs o ejemplos. Usa marcadores (`<RUT_EMPRESA>`, `76.xxx.xxx-x`, `dte@ejemplo.cl`) o valores obviamente falsos. Las pruebas generan sus propios datos.
3. **Ambiente**: todo desarrollo y prueba va contra certificación (`maullin.sii.cl`). Nunca contra producción (`palena.sii.cl`). Las pruebas no deben hacer llamadas de red reales al SII, Graph ni S3.
4. **Folios**: nunca reutilizar un folio ni emitir sin clave de idempotencia. El folio se asigna al documento en la misma transacción en que se reserva.
5. **Clave tributaria**: jamás usarla ni guardarla. La autenticación es con el certificado.
6. **Errores y logs sin secretos**: un mensaje de error nunca incluye valores de certificado, llaves ni cuerpos de solicitud.
7. **XML firmado**: no agregues saltos de línea dentro del `<TED>` ni modifiques bytes cubiertos por una firma después de firmarlos; los saltos de línea van solo entre etiquetas y antes de firmar; ninguna línea del XML puede llegar a 4090 caracteres. Todo lo que va al SII es ISO-8859-1. Ver [docs/certificacion.md](docs/certificacion.md#errores-conocidos-del-sii-y-cómo-se-resolvieron).
8. **No afirmes lo que no verificaste del SII.** Los supuestos van marcados `VERIFICAR`. Nunca escribas que este software está «certificado» o «autorizado» por el SII: el SII autoriza a cada contribuyente.
9. **No toques** los XSD de `esquemas/` salvo para actualizarlos desde el SII (y documenta la fuente en `esquemas/LEEME.md`).
10. **Subidas multipart al SII**: solo con `cuerpoMultipart` (`src/sii/envio.ts`): el `FormData` de undici corta archivos grandes.

## Convenciones

- TypeScript estricto, ESM. Imports sin extensión.
- Nombres de dominio en español (`documento`, `folio`, `empresa`).
- Validación de entradas con zod en los bordes; reglas de negocio en `src/emision/validacion.ts`.
- Los bordes (SII, Graph, almacén, reloj, cola) entran por `Dependencias` para poder simularlos en pruebas.
- Commits convencionales en español: `feat(ámbito): ...`, `fix(ámbito): ...`.
- Si cambias comportamiento, una ruta o una variable de entorno, actualiza el doc correspondiente en el mismo cambio.
- Antes de dar algo por terminado: `pnpm typecheck`, `pnpm test` y `pnpm lint` pasan.
