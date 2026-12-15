import 'dotenv/config';
import { AlmacenR2 } from './almacen';
import { crearCola } from './cola';
import { config } from './config';
import { prismaCompartido } from './db';
import { crearBuzon } from './correo/buzon';
import { crearEnviarCorreo } from './correo/graph';
import { crearNotificarRecibido } from './recepcion/recibir';
import { crearAlertar } from './notificaciones/alertas';
import { crearEntregar, crearNotificarEstado } from './trabajos/entrega';
import { clienteSiiReal, type DependenciasWorker } from './trabajos/dependencias';
import { registrarTrabajos } from './trabajos/registro';

const { boss, encolar } = await crearCola(config.DATABASE_URL);

const prisma = prismaCompartido();
const almacen = AlmacenR2.desdeConfig(config);
const enviarCorreo =
  config.GRAPH_TENANT_ID && config.GRAPH_CLIENT_ID && config.GRAPH_CLIENT_SECRET
    ? crearEnviarCorreo({ tenantId: config.GRAPH_TENANT_ID, clientId: config.GRAPH_CLIENT_ID, clientSecret: config.GRAPH_CLIENT_SECRET, remitente: config.CORREO_REMITENTE })
    : undefined;
if (!enviarCorreo) console.warn('GRAPH_* sin configurar: no se enviarán correos ni alertas por correo (las alertas van al log)');
const buzon =
  config.GRAPH_TENANT_ID && config.GRAPH_CLIENT_ID && config.GRAPH_CLIENT_SECRET
    ? crearBuzon({ tenantId: config.GRAPH_TENANT_ID, clientId: config.GRAPH_CLIENT_ID, clientSecret: config.GRAPH_CLIENT_SECRET, remitente: config.CORREO_REMITENTE, buzon: config.BUZON_RECEPCION })
    : undefined;
const alertar = crearAlertar(enviarCorreo, config.CORREO_ALERTAS);

const deps: DependenciasWorker = {
  prisma,
  reloj: () => new Date(),
  llaveMaestra: Buffer.from(config.LLAVE_MAESTRA, 'base64'),
  alertar,
  umbralFolios: config.UMBRAL_FOLIOS,
  almacen,
  encolar,
  clienteSii: clienteSiiReal,
  notificarEstado: crearNotificarEstado({ prisma, alertar, llaveMaestra: Buffer.from(config.LLAVE_MAESTRA, 'base64') }),
  notificarRecibido: crearNotificarRecibido({ prisma, alertar, llaveMaestra: Buffer.from(config.LLAVE_MAESTRA, 'base64') }),
  buzon,
  // BUZON_DESDE, o el momento en que arranca el worker: la primera lectura del buzón no recorre un mes de historia.
  buzonDesde: config.BUZON_DESDE ? new Date(config.BUZON_DESDE) : new Date(),
  enviarCorreo,
  entregar: crearEntregar({ prisma, almacen, llaveMaestra: Buffer.from(config.LLAVE_MAESTRA, 'base64'), reloj: () => new Date(), alertar }, enviarCorreo, config.CORREO_PRUEBAS),
};

await registrarTrabajos(boss, deps);
console.log('worker listo');

const apagar = async () => {
  await boss.stop();
  process.exit(0);
};
process.on('SIGTERM', apagar);
process.on('SIGINT', apagar);
