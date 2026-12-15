import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Empresa } from './generated/prisma/client';

export type { PrismaClient };

/** Lo que usan el XML y el PDF de la empresa emisora (nada de certificados ni claves). */
export type EmpresaEmisora = Pick<
  Empresa,
  'rut' | 'razonSocial' | 'giro' | 'acteco' | 'direccion' | 'comuna' | 'ciudad' | 'resolucionNumero' | 'resolucionFecha' | 'ambiente'
>;

export function crearPrisma(connectionString: string): PrismaClient {
  // Prisma 7 exige un driver adapter: ya no hay motor binario por defecto.
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }), log: ['error'] });
}

let compartido: PrismaClient | undefined;

/** Cliente de proceso, perezoso: importar módulos no debe abrir conexiones. */
export function prismaCompartido(): PrismaClient {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Falta DATABASE_URL');
  compartido ??= crearPrisma(url);
  return compartido;
}
