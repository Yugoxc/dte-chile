# Cómo contribuir

Gracias por querer mejorar `dte-chile`. Este documento dice cómo preparar el entorno y qué se espera de un cambio.

## Antes de empezar

- Lee el [README](README.md) y [docs/instalacion.md](docs/instalacion.md).
- Si el cambio es grande, abre primero un issue para conversarlo.
- Si encontraste una **vulnerabilidad**, no abras un issue: sigue [SECURITY.md](SECURITY.md).

## Entorno

- **Node 22** (`nvm use`, lee `.nvmrc`). Otras versiones pueden romper dependencias y pruebas.
- **pnpm** (`corepack enable`). No uses npm ni yarn: el `pnpm-lock.yaml` es la fuente de verdad.
- Docker, para la base de desarrollo (`docker compose up -d db`, puerto `127.0.0.1:54330`).
- `xmllint` (`libxml2-utils` en Debian y Ubuntu).

```bash
pnpm install
docker compose up -d db
pnpm db:generate
pnpm db:deploy
```

## Antes de abrir un pull request

Corre las tres verificaciones y que pasen:

```bash
pnpm typecheck
pnpm test
pnpm lint
```

- Todo cambio de comportamiento lleva **pruebas**. Las pruebas no tocan el SII, Graph ni S3: todo eso se simula. Las de datos usan la base de `docker-compose.yml` y **vacían sus tablas**: no las apuntes a una base con datos que quieras conservar.
- Si tu cambio altera lo que hace el sistema, una ruta, una variable de entorno o un procedimiento, **actualiza los docs** en el mismo PR (`docs/`, `README.md`, `.env.ejemplo`).
- Si cambias `prisma/schema.prisma`, incluye la migración (`pnpm db:migrate`).
- Cambios en `esquemas/` solo para reflejar una versión nueva publicada por el SII (ver [esquemas/LEEME.md](esquemas/LEEME.md)).

## Estilo

- **Commits convencionales, en español**: `feat(ámbito): ...`, `fix(ámbito): ...`, `docs: ...`, `test: ...`, `refactor: ...`. El mensaje explica el porqué, no solo el qué.
- Código y comentarios en español de Chile. Los comentarios explican el **porqué** (una restricción del SII, una decisión), no repiten lo que dice el código.
- Cambios pequeños y enfocados. Un PR, una idea.
- Sin dependencias nuevas sin justificarlas en el PR.

## Reglas que no se negocian

1. **Nunca subas certificados, CAF, XML ni PDF reales**: ni al código, ni a las pruebas, ni a un issue, ni en una captura. Tampoco claves, tokens ni secretos. Las pruebas generan sus propios certificados y CAF en memoria. Revisa tu diff antes de empujar.
2. **Todo contra el ambiente de certificación** (`maullin.sii.cl`). Nunca desarrolles ni pruebes contra producción del SII.
3. **No reutilices folios** ni debilites la idempotencia.
4. **No uses la clave tributaria** del SII en ningún flujo.
5. **Los errores y logs no llevan secretos.** Si agregas un mensaje, piensa qué valor podría colarse.
6. **No afirmes cosas del SII que no verificaste.** Si algo es un supuesto, márcalo con `VERIFICAR` en el código y dilo en el PR. Nunca escribas en el código ni en los docs que el software está «certificado» o «autorizado» por el SII: el SII autoriza a cada contribuyente, no a un software.
7. **XML y firmas**: no agregues saltos de línea ni espacios dentro de un elemento ya firmado ni dentro de `<TED>`. Si tocas la generación del XML, revisa la lección en [docs/certificacion.md](docs/certificacion.md#errores-conocidos-del-sii-y-cómo-se-resolvieron).

## Reportar errores

Un buen issue trae: qué hiciste, qué esperabas, qué pasó, versión de Node y del repo, y el mensaje de error **sin secretos ni datos reales**. Si el problema es con el SII, pega el código y el texto que devolvió, sin RUT reales ni trackId reales.

## Licencia de las contribuciones

Al enviar un cambio aceptas que se distribuya bajo la licencia del proyecto (ver `LICENSE`).
