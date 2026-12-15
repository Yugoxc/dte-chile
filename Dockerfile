# Imagen de producción de dte-chile: la usan web, worker y migrar (cambia solo el comando).
#
# El runtime es `tsx` (sin compilar a dist), igual que en desarrollo: lo que se prueba
# es lo que corre. Se instalan también las dependencias de desarrollo porque `prisma`
# (CLI de migraciones) vive ahí y la imagen debe poder migrar.
# `libxml2-utils` trae `xmllint`, que valida cada DTE contra los XSD oficiales del SII
# antes de firmarlo y subirlo: sin él no se puede emitir.

FROM node:22-bookworm-slim
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
ENV NODE_ENV=production
RUN apt-get update \
 && apt-get install -y --no-install-recommends libxml2-utils \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable
WORKDIR /app

COPY package.json pnpm-lock.yaml ./
# NODE_ENV=production haría que pnpm omita las dependencias de desarrollo.
RUN NODE_ENV=development pnpm install --frozen-lockfile

COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json ./
# El cliente generado queda en src/generated (no se commitea).
RUN pnpm prisma generate

COPY esquemas ./esquemas
COPY src ./src
# Los scripts operativos (cargar empresa, CAF, servicio) se corren dentro del contenedor:
# el certificado y la llave maestra no deben salir del servidor.
COPY scripts ./scripts

# Usuario sin privilegios; con home porque varias herramientas de Node escriben en $HOME/.cache.
RUN groupadd --system --gid 1001 sii \
 && useradd --system --uid 1001 --gid sii --create-home --home-dir /home/sii sii
ENV HOME=/home/sii
ENV PATH="/app/node_modules/.bin:$PATH"
USER sii
EXPOSE 3000

# Se invoca node directo y no `pnpm run`: pnpm llega por corepack, que en el primer uso
# intenta descargarse a $HOME/.cache (red en cada arranque, y falla sin salida a internet).
CMD ["node", "--import", "tsx", "src/web.ts"]
