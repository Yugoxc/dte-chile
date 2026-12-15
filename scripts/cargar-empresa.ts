// Carga (o actualiza) una empresa emisora y su certificado, cifrado en reposo.
// Uso: pnpm tsx scripts/cargar-empresa.ts <datos.json> <certificado.pfx>
// Pide la clave del .pfx sin mostrarla. El JSON tiene los campos de
// `datosEmpresa` (src/empresas.ts): rut, razonSocial, giro, acteco, direccion,
// comuna, ciudad, correoIntercambio, ambiente, resolucionNumero, resolucionFecha.
// Al ACTUALIZAR una empresa existente (p. ej. renovar el certificado), ambiente y resolución son
// opcionales: si no vienen, se conservan los que ya tiene. Para una empresa nueva la resolución es obligatoria.
// Necesita DATABASE_URL y LLAVE_MAESTRA (en producción, dentro del contenedor).
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { cargarEmpresa, datosEmpresa } from '../src/empresas';
import { config } from '../src/config';
import { prismaCompartido } from '../src/db';
import { pedirClave } from './ayudas/clave';

const [rutaJson, rutaPfx] = process.argv.slice(2);
if (!rutaJson || !rutaPfx) {
  console.error('Uso: pnpm tsx scripts/cargar-empresa.ts <datos.json> <certificado.pfx>');
  process.exit(1);
}
const datos = datosEmpresa.parse(JSON.parse(readFileSync(rutaJson, 'utf8')));
const clave = await pedirClave('Clave del certificado (no se muestra): ');
const prisma = prismaCompartido();
try {
  const e = await cargarEmpresa(prisma, datos, readFileSync(rutaPfx), clave, Buffer.from(config.LLAVE_MAESTRA, 'base64'));
  console.log(`Empresa ${e.rut} (${e.razonSocial}) cargada; certificado vence el ${e.certificadoVenceEl.toISOString().slice(0, 10)}`);
} finally {
  await prisma.$disconnect();
}
