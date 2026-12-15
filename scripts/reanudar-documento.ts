// Reanuda un documento en estado `error` que ya tiene folio: reutiliza su folio y su XML
// (nunca reserva otro) y lo devuelve a la cola de emisión. Es lo mismo que
// POST /admin/documentos/:id/reanudar, sin necesitar un token.
// Uso (en producción, dentro del contenedor del worker):
//   docker compose exec -T worker node --import tsx scripts/reanudar-documento.ts <documentoId>
import 'dotenv/config';
import { crearCola } from '../src/cola';
import { config } from '../src/config';
import { prismaCompartido } from '../src/db';
import { ErrorReanudar, reanudarDocumento } from '../src/emision/reanudar';

const [documentoId] = process.argv.slice(2);
if (!documentoId) {
  console.error('Uso: node --import tsx scripts/reanudar-documento.ts <documentoId>');
  process.exit(1);
}
const prisma = prismaCompartido();
const { boss, encolar } = await crearCola(config.DATABASE_URL);
let codigo = 0;
try {
  const r = await reanudarDocumento({ prisma, encolar }, documentoId, { via: 'script' });
  console.log(`Documento ${r.id} reanudado (estado ${r.estado}); el worker lo retoma con su mismo folio y XML.`);
} catch (e) {
  if (!(e instanceof ErrorReanudar)) throw e;
  console.error(e.message);
  codigo = 1;
} finally {
  await boss.stop({ graceful: true, timeout: 5000 });
  await prisma.$disconnect();
}
process.exit(codigo);
