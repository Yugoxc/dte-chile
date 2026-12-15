// Crea un servicio que puede llamar a la API. Imprime el token UNA sola vez y
// guarda solo su hash; si se pierde, se crea otro servicio.
// Uso: pnpm tsx scripts/crear-servicio.ts <nombre> <rut,rut,...> [webhookUrl]
import 'dotenv/config';
import { crearServicio } from '../src/auth/servicios';
import { config } from '../src/config';
import { prismaCompartido } from '../src/db';

const [nombre, ruts, webhookUrl] = process.argv.slice(2);
if (!nombre || !ruts) {
  console.error('Uso: pnpm tsx scripts/crear-servicio.ts <nombre> <rut,rut,...> [webhookUrl]');
  process.exit(1);
}
const prisma = prismaCompartido();
try {
  const { servicio, token, webhookSecreto } = await crearServicio(prisma, { nombre, empresas: ruts.split(','), webhookUrl }, Buffer.from(config.LLAVE_MAESTRA, 'base64'));
  console.log(`Servicio «${servicio.nombre}» creado para: ${servicio.empresas.join(', ')}`);
  console.log(`Token (guárdalo ahora, no se vuelve a mostrar):\n${token}`);
  if (webhookSecreto) console.log(`Secreto del webhook (para verificar X-Sii-Firma; se guarda cifrado y no se vuelve a mostrar):\n${webhookSecreto}`);
} finally {
  await prisma.$disconnect();
}
