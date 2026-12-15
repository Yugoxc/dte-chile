# Instalación

Dos caminos: desarrollo local y despliegue con Docker. En ambos, empieza en el ambiente de certificación del SII.

## Desarrollo local

### Requisitos

- Node.js 22. El repo trae `.nvmrc`: `nvm use`. Con Node 25 u otras versiones pueden fallar las dependencias nativas y las pruebas.
- pnpm 10: `corepack enable` y listo (la versión exacta está en `package.json`).
- Docker, para la base de datos de desarrollo.
- `xmllint`: en macOS ya viene; en Debian o Ubuntu, `sudo apt-get install libxml2-utils`. Las pruebas y la emisión validan cada XML contra los XSD del SII con él.

### Pasos

```bash
nvm use
corepack enable
pnpm install

cp .env.ejemplo .env
openssl rand -base64 32      # pega el resultado en LLAVE_MAESTRA dentro de .env

docker compose up -d db      # contenedor dte-chile-db-dev, solo en 127.0.0.1:54330
pnpm db:generate             # genera el cliente de Prisma en src/generated (no se commitea)
pnpm db:deploy               # aplica las migraciones a la base de desarrollo
```

Ajusta `DATABASE_URL` en `.env` para que apunte a esa base:

```
DATABASE_URL=postgresql://sii:sii@localhost:54330/sii
```

El puerto es 54330 a propósito, para no chocar con otros PostgreSQL locales. El usuario y la clave `sii` son solo de desarrollo y la base queda atada a `127.0.0.1`.

Para correr el servicio necesitas dos procesos, en terminales distintas:

```bash
pnpm dev       # API con recarga (node --watch). Escucha en PUERTO (3000 por defecto)
pnpm worker    # trabajos: emitir, seguir, entregar, leer el buzón, vigilancias
```

Comprueba que está vivo:

```bash
curl http://localhost:3000/salud
# {"ok":true,"ambiente":null,"certificadoVenceEnDias":null}   (sin empresas cargadas)
```

`pnpm dev` y `pnpm worker` exigen `R2_ENDPOINT`, `R2_ACCESS_KEY_ID` y `R2_SECRET_ACCESS_KEY` al arrancar: sin almacén S3 no parten. Usa un bucket de pruebas; mira [configuracion.md](configuracion.md). Sin `GRAPH_*` el servicio arranca igual, pero no manda correos y las alertas quedan en el log.

### Pruebas y verificación

```bash
pnpm test         # node --test, concurrencia 1; usa la base de docker compose
pnpm typecheck    # tsc --noEmit
pnpm lint         # eslint
```

Las pruebas toman `DATABASE_URL` del entorno si existe; si no, usan `postgresql://sii:sii@localhost:54330/sii`. Vacían las tablas de negocio entre pruebas: **nunca** apuntes `DATABASE_URL` a una base con datos que quieras conservar al correr `pnpm test`.

Las pruebas no tocan el SII, Graph ni S3: todo eso se simula. Usan certificados y CAF generados en memoria.

### Base de datos

Las migraciones están en `prisma/migrations` y se aplican con `pnpm db:deploy` (`prisma migrate deploy`). Si cambias `prisma/schema.prisma`, crea la migración con `pnpm db:migrate` (`prisma migrate dev`) y commitéala.

## Despliegue con Docker

El `Dockerfile` construye una sola imagen que sirve para los tres usos; solo cambia el comando:

| Uso | Comando |
|---|---|
| Web (por defecto) | `node --import tsx src/web.ts` |
| Worker | `node --import tsx src/worker.ts` |
| Migraciones | `prisma migrate deploy` |

La imagen ejecuta TypeScript con `tsx` (sin compilar), igual que en desarrollo, e incluye `libxml2-utils`, los XSD y los scripts operativos. Corre con un usuario sin privilegios.

### Construir

```bash
docker build -t dte-chile:latest .
```

### Ejemplo de `docker-compose` de producción

Es un ejemplo genérico para adaptar. No es parte del repo. Ajusta nombres, redes y volúmenes a tu infraestructura.

```yaml
services:
  db:
    image: postgres:16
    restart: unless-stopped
    environment:
      POSTGRES_USER: ${POSTGRES_USER}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
      POSTGRES_DB: ${POSTGRES_DB}
    volumes:
      - dte-pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}"]
      interval: 5s
      timeout: 3s
      retries: 20

  migrar:
    image: dte-chile:latest
    command: ["prisma", "migrate", "deploy"]
    env_file: .env.prod
    depends_on:
      db: { condition: service_healthy }
    restart: "no"

  web:
    image: dte-chile:latest
    restart: unless-stopped
    env_file: .env.prod
    depends_on:
      migrar: { condition: service_completed_successfully }
    # No publiques el puerto a internet. Ponlo detrás de un proxy inverso con TLS.
    expose: ["3000"]
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://localhost:3000/salud').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 30s
      timeout: 5s
      retries: 3

  worker:
    image: dte-chile:latest
    command: ["node", "--import", "tsx", "src/worker.ts"]
    restart: unless-stopped
    env_file: .env.prod
    depends_on:
      migrar: { condition: service_completed_successfully }

volumes:
  dte-pgdata:
```

Notas:

- `DATABASE_URL` en `.env.prod` debe usar el host del servicio de base (`db`) y las mismas credenciales que `POSTGRES_*`.
- Guarda `.env.prod` con permisos `600`, fuera del repo. Mira [configuracion.md](configuracion.md) para cada variable.
- Corre **un solo worker**: está pensado con concurrencia 1.
- La base debe respaldarse. Contiene los CAF (cifrados), el certificado (cifrado) y el registro de folios usados. Guarda también `LLAVE_MAESTRA` en un lugar aparte: sin ella el respaldo no se puede descifrar.

### Healthcheck

`GET /salud` no pide autenticación. Responde:

```json
{ "ok": true, "ambiente": "certificacion", "certificadoVenceEnDias": 214 }
```

Responde `503` con `{"ok": false}` si la base no contesta. `ambiente` y `certificadoVenceEnDias` salen de la primera empresa cargada (son `null` si no hay ninguna).

### Red y exposición

- La API no habla TLS. Ponla detrás de un proxy inverso con HTTPS.
- Limita quién puede llegar a ella (por IP, red privada o VPN). Toda ruta `/v1` y `/admin` exige un token de servicio, pero no hay motivo para exponer la API a internet.
- Las rutas `/admin/*` son para operación. No las publiques en el proxy: lo administrativo se puede hacer con los scripts dentro del contenedor. Ver [operacion.md](operacion.md).
- El worker no recibe tráfico entrante. Necesita salida a internet hacia el SII (`maullin.sii.cl`, `palena.sii.cl`, `ws2.sii.cl` y `ws1.sii.cl`), Microsoft (`login.microsoftonline.com`, `graph.microsoft.com`) y el almacén S3. La web también sale al SII para aceptar o reclamar documentos recibidos.

### Primer arranque

Con la base migrada y los procesos arriba, sigue con [operacion.md](operacion.md): cargar la empresa y su certificado, los CAF y crear las credenciales de servicio. Después, si eres emisor nuevo, [certificacion.md](certificacion.md).
