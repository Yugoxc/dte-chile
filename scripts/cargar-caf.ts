// Carga un CAF (archivo de folios del SII) de una empresa, con la llave privada cifrada.
// Uso (en producción, dentro del contenedor: el .xml del CAF no debe quedar en el repo):
//   docker compose exec -T web node --import tsx scripts/cargar-caf.ts <rut> <certificacion|produccion> /dev/stdin < caf.xml
// El ambiente es obligatorio: el CAF no lo dice y un CAF solo sirve para documentos de su ambiente
// (el mismo rango puede cargarse una vez en certificacion y otra en produccion).
// Es lo mismo que POST /admin/empresas/:rut/caf, sin necesitar un token.
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { cargarCaf } from '../src/emision/folios';
import { config } from '../src/config';
import { prismaCompartido } from '../src/db';
import { normalizarRut, rutValido } from '../src/rut';
import { desdeIso88591 } from '../src/sii/codificacion';

const [rut, ambiente, ruta] = process.argv.slice(2);
if (!rut || !ruta || !rutValido(rut) || (ambiente !== 'certificacion' && ambiente !== 'produccion')) {
  console.error('Uso: node --import tsx scripts/cargar-caf.ts <rut> <certificacion|produccion> <caf.xml>');
  process.exit(1);
}
const bytes = readFileSync(ruta);
// El SII entrega el CAF en ISO-8859-1; leerlo como UTF-8 corrompería las tildes de la razón social.
const xml = /encoding=["']utf-8["']/i.test(bytes.subarray(0, 100).toString('latin1')) ? bytes.toString('utf8') : desdeIso88591(bytes);
const prisma = prismaCompartido();
try {
  const empresa = await prisma.empresa.findUnique({ where: { rut: normalizarRut(rut) } });
  if (!empresa) throw new Error(`la empresa ${rut} no está cargada (scripts/cargar-empresa.ts)`);
  const { caf, disponibles } = await cargarCaf(prisma, empresa, xml, Buffer.from(config.LLAVE_MAESTRA, 'base64'), ambiente, {
    alertar: async (asunto, detalle) => console.warn(`${asunto}: ${detalle}`),
    umbral: config.UMBRAL_FOLIOS,
  });
  await prisma.auditoria.create({ data: { accion: 'caf_cargado', empresaRut: empresa.rut, datos: { tipo: caf.tipo, ambiente, desde: caf.desde, hasta: caf.hasta, via: 'script' } } });
  console.log(`CAF cargado (${ambiente}): tipo ${caf.tipo}, folios ${caf.desde}-${caf.hasta}; disponibles de ese tipo: ${disponibles}`);
} finally {
  await prisma.$disconnect();
}
