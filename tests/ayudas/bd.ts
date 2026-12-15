import { crearPrisma, type PrismaClient } from '../../src/db';

// Las pruebas de datos usan la base de docker-compose.yml (puerto 54330) o la
// que indique DATABASE_URL (en CI, el servicio de Postgres del workflow).
export const URL_BD_PRUEBA = process.env.DATABASE_URL ?? 'postgresql://sii:sii@localhost:54330/sii';

export function prismaDePrueba(): PrismaClient {
  return crearPrisma(URL_BD_PRUEBA);
}

/** Vacía todas las tablas de negocio entre pruebas (no toca el esquema de pg-boss). */
export async function limpiarBd(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "Auditoria","Documento","Envio","Caf","Servicio","Empresa","ContribuyenteAutorizado","Recibido","CorreoProcesado" RESTART IDENTITY CASCADE',
  );
}
