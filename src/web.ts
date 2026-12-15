import 'dotenv/config';
import { AlmacenR2 } from './almacen';
import { crearCola } from './cola';
import { crearEnviarCorreo } from './correo/graph';
import { crearAlertar } from './notificaciones/alertas';
import { config } from './config';
import { prismaCompartido } from './db';
import { construirServidor } from './servidor';
import { clienteSiiReal } from './trabajos/dependencias';

const { encolar } = await crearCola(config.DATABASE_URL);

const alertar = crearAlertar(
  config.GRAPH_TENANT_ID && config.GRAPH_CLIENT_ID && config.GRAPH_CLIENT_SECRET
    ? crearEnviarCorreo({ tenantId: config.GRAPH_TENANT_ID, clientId: config.GRAPH_CLIENT_ID, clientSecret: config.GRAPH_CLIENT_SECRET, remitente: config.CORREO_REMITENTE })
    : undefined,
  config.CORREO_ALERTAS,
);

const app = construirServidor({
  prisma: prismaCompartido(),
  reloj: () => new Date(),
  llaveMaestra: Buffer.from(config.LLAVE_MAESTRA, 'base64'),
  alertar,
  umbralFolios: config.UMBRAL_FOLIOS,
  almacen: AlmacenR2.desdeConfig(config),
  encolar,
  clienteSii: clienteSiiReal,
});

// 0.0.0.0 dentro del contenedor: el aislamiento lo da la red Docker interna
// (sin puertos publicados), no la dirección de escucha.
await app.listen({ port: config.PUERTO, host: '0.0.0.0' });
