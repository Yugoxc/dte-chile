// Paso de certificación a producción (lo corre quien opera el servicio, al final, con la certificación aprobada por el SII).
// Mismo efecto que POST /admin/empresas/:rut/produccion, sin necesitar un token. No pide ninguna clave: usa la
// empresa y el certificado ya cargados en la base. Sin vuelta atrás automática (docs/operacion.md, sección «Paso a producción»).
//
// SIN `--aplicar` solo revisa e informa qué falta (no cambia nada); con `--aplicar` hace el cambio.
// Uso (dentro del contenedor del worker):
//   node --import tsx scripts/pasar-a-produccion.ts <rut> --resolucion-numero <n> --resolucion-fecha AAAA-MM-DD [--aplicar]
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { config } from '../src/config';
import { prismaCompartido } from '../src/db';
import { ErrorProduccion, pasarAProduccion, revisarProduccion } from '../src/empresas/produccion';
import { normalizarRut, rutValido } from '../src/rut';
import { clienteSiiReal } from '../src/trabajos/dependencias';

const USO = 'Uso: pasar-a-produccion.ts <rut> --resolucion-numero <n> --resolucion-fecha AAAA-MM-DD [--aplicar]';
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    'resolucion-numero': { type: 'string' },
    'resolucion-fecha': { type: 'string' },
    aplicar: { type: 'boolean', default: false },
  },
});
const [rutArg] = positionals;
const numero = Number(values['resolucion-numero']);
const fecha = values['resolucion-fecha'];
if (!rutArg || !rutValido(rutArg) || positionals.length !== 1 || !Number.isInteger(numero) || !fecha) {
  console.error(USO);
  process.exit(1);
}

const prisma = prismaCompartido();
const deps = { prisma, reloj: () => new Date(), llaveMaestra: Buffer.from(config.LLAVE_MAESTRA, 'base64'), clienteSii: clienteSiiReal };
let codigo = 0;
try {
  const empresa = await prisma.empresa.findUnique({ where: { rut: normalizarRut(rutArg) } });
  if (!empresa) throw new ErrorProduccion(`la empresa ${rutArg} no está cargada`);
  const revision = await revisarProduccion(deps, empresa.id);
  if (!revision.listo) {
    console.error(`No está lista para producción (${empresa.rut}):`);
    for (const f of revision.faltas) console.error(`  - ${f}`);
    codigo = 1;
  } else if (!values.aplicar) {
    console.log(`Lista para producción (${empresa.rut}): todas las revisiones pasan. Para aplicar el cambio, repetir con --aplicar.`);
  } else {
    await pasarAProduccion(deps, empresa.id, { resolucionNumero: numero, resolucionFecha: fecha }, { via: 'script' });
    const ahora = await prisma.empresa.findUniqueOrThrow({ where: { id: empresa.id } });
    console.log(`${empresa.rut} pasó a producción (resolución ${ahora.resolucionNumero} del ${fecha}) el ${ahora.produccionDesde?.toISOString()}. Desde ahora los documentos nuevos salen por palena.sii.cl con CAF de producción.`);
  }
} catch (e) {
  if (!(e instanceof ErrorProduccion)) throw e;
  console.error(e.message);
  codigo = 1;
} finally {
  await prisma.$disconnect();
}
process.exit(codigo);
