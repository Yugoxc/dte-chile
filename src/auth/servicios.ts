import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { prismaCompartido, type PrismaClient } from '../db';
import type { Servicio } from '../generated/prisma/client';
import { normalizarRut } from '../rut';
import { cifrarTexto, descifrarTexto } from '../seguridad/cifrado';

export type { Servicio };

const hashDe = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * Autentica a quien llama por el header `Authorization: Bearer <token>`.
 * Solo se guarda el sha256 del token: si se filtra la base, los tokens no sirven.
 */
export async function autenticarServicio(
  header: string | undefined,
  prisma: PrismaClient = prismaCompartido(),
): Promise<Servicio | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  if (!m) return null;
  const hash = hashDe(m[1]);
  const servicio = await prisma.servicio.findUnique({ where: { tokenHash: hash } });
  if (!servicio) return null;
  // Comparación en tiempo constante, además de la búsqueda por hash.
  const a = Buffer.from(servicio.tokenHash, 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b) ? servicio : null;
}

export function puedeOperar(s: Servicio, rut: string): boolean {
  try {
    return s.empresas.includes(normalizarRut(rut));
  } catch {
    return false;
  }
}

/**
 * Crea el servicio y devuelve el token y el secreto del webhook: se muestran UNA sola vez.
 * El secreto del webhook se guarda CIFRADO con la llave maestra (quien lea la base no puede
 * falsificar webhooks); el token solo se guarda como hash.
 */
export async function crearServicio(
  prisma: PrismaClient,
  datos: { nombre: string; empresas: string[]; webhookUrl?: string },
  llaveMaestra: Buffer,
): Promise<{ servicio: Servicio; token: string; webhookSecreto: string | null }> {
  const token = `sii_${randomBytes(32).toString('base64url')}`;
  const webhookSecreto = datos.webhookUrl ? randomBytes(32).toString('base64url') : null;
  const servicio = await prisma.servicio.create({
    data: {
      nombre: datos.nombre,
      tokenHash: hashDe(token),
      empresas: datos.empresas.map(normalizarRut),
      webhookUrl: datos.webhookUrl ?? null,
      webhookSecreto: webhookSecreto ? cifrarTexto(webhookSecreto, llaveMaestra) : null,
    },
  });
  return { servicio, token, webhookSecreto };
}

/** El secreto del webhook en claro, para firmar. Lanza ErrorCifrado si la llave no corresponde. */
export function secretoDeWebhook(servicio: Pick<Servicio, 'webhookSecreto'>, llaveMaestra: Buffer): string | null {
  return servicio.webhookSecreto ? descifrarTexto(servicio.webhookSecreto, llaveMaestra) : null;
}
