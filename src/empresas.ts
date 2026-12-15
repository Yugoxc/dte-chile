import { z } from 'zod';
import type { PrismaClient } from './db';
import { cifrar, cifrarTexto } from './seguridad/cifrado';
import { leerPfx } from './sii/certificado';
import { normalizarRut, rutValido } from './rut';

export const datosEmpresa = z.object({
  rut: z.string().refine(rutValido, 'RUT inválido').transform(normalizarRut),
  razonSocial: z.string().min(1).max(100),
  giro: z.string().min(1).max(80),
  acteco: z.array(z.number().int().positive()).min(1).max(4),
  direccion: z.string().min(1).max(70),
  comuna: z.string().min(1).max(20),
  ciudad: z.string().min(1).max(20),
  correoIntercambio: z.string().email(),
  // Opcionales a propósito: al renovar el certificado de una empresa que ya está en producción,
  // un datos.json sin estos campos no debe devolverla a certificación ni borrar su resolución.
  // Al crear la empresa, la resolución es obligatoria y el ambiente parte en certificación.
  ambiente: z.enum(['certificacion', 'produccion']).optional(),
  resolucionNumero: z.number().int().nonnegative().optional(),
  resolucionFecha: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});
export type DatosEmpresa = z.infer<typeof datosEmpresa>;

/**
 * Crea o actualiza la empresa guardando el certificado y su clave cifrados.
 * Falla antes de guardar si la clave del .pfx no abre o si el certificado ya venció.
 */
export async function cargarEmpresa(
  prisma: PrismaClient,
  datos: DatosEmpresa,
  pfx: Buffer,
  claveCertificado: string,
  llaveMaestra: Buffer,
  ahora: Date = new Date(),
) {
  const cert = leerPfx(pfx, claveCertificado);
  if (cert.venceEl <= ahora) throw new Error('el certificado ya está vencido');
  const existente = await prisma.empresa.findUnique({ where: { rut: datos.rut }, select: { id: true } });
  if (!existente && (datos.resolucionNumero === undefined || datos.resolucionFecha === undefined)) {
    throw new Error('empresa nueva: faltan el número y la fecha de la resolución (resolucionNumero y resolucionFecha)');
  }
  const campos = {
    razonSocial: datos.razonSocial,
    giro: datos.giro,
    acteco: datos.acteco,
    direccion: datos.direccion,
    comuna: datos.comuna,
    ciudad: datos.ciudad,
    correoIntercambio: datos.correoIntercambio,
    // Solo cambian si vienen explícitos (ver el esquema).
    ...(datos.ambiente !== undefined ? { ambiente: datos.ambiente } : {}),
    ...(datos.resolucionNumero !== undefined ? { resolucionNumero: datos.resolucionNumero } : {}),
    ...(datos.resolucionFecha !== undefined ? { resolucionFecha: new Date(`${datos.resolucionFecha}T00:00:00Z`) } : {}),
    certificadoCifrado: cifrar(pfx, llaveMaestra),
    certificadoClaveCifrada: cifrarTexto(claveCertificado, llaveMaestra),
    certificadoVenceEl: cert.venceEl,
  };
  return prisma.empresa.upsert({
    where: { rut: datos.rut },
    create: {
      rut: datos.rut,
      ...campos,
      ambiente: datos.ambiente ?? 'certificacion',
      // En una empresa nueva ya se comprobó arriba que vienen.
      resolucionNumero: datos.resolucionNumero ?? 0,
      resolucionFecha: new Date(`${datos.resolucionFecha ?? '1970-01-01'}T00:00:00Z`),
    },
    update: campos,
  });
}
