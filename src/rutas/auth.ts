import type { FastifyReply, FastifyRequest } from 'fastify';
import { autenticarServicio, puedeOperar, type Servicio } from '../auth/servicios';
import type { Dependencias } from '../dependencias';

/**
 * Exige un token de servicio válido con permiso sobre `rut`.
 * Devuelve el servicio, o responde 401/403 y devuelve null.
 */
export async function exigirServicio(
  deps: Dependencias,
  req: FastifyRequest,
  reply: FastifyReply,
  rut: string,
): Promise<Servicio | null> {
  const servicio = await autenticarServicio(req.headers.authorization, deps.prisma);
  if (!servicio) {
    await reply.code(401).send({ error: 'no autenticado' });
    return null;
  }
  if (!puedeOperar(servicio, rut)) {
    await reply.code(403).send({ error: 'sin permiso sobre esta empresa' });
    return null;
  }
  return servicio;
}
