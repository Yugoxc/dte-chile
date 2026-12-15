import { MockAgent } from 'undici';

type Respuesta = { statusCode: number; data: object };

export interface AdjuntoFalso {
  id: string;
  nombre: string;
  tipo?: string;
  bytes: Buffer;
  /** Lo que «dice» Graph que pesa (por defecto, lo real). */
  tamano?: number;
  /** Graph «responde bien» pero sin contentBytes: un correo envenenado que ninguna repetición arregla. */
  sinContenido?: boolean;
  /** '#microsoft.graph.fileAttachment' por defecto. */
  odata?: string;
}
export interface MensajeFalso {
  id: string;
  /** null = mensaje sin remitente (un borrador). */
  de?: string | null;
  recibido: string;
  adjuntos: AdjuntoFalso[];
}

export const BUZON = 'dte@ejemplo.cl';
export const CFG_GRAPH = { tenantId: 'tenant-1', clientId: 'cliente-1', clientSecret: 'secreto-de-prueba', remitente: BUZON, buzon: BUZON };
const BASE = `/v1.0/users/${encodeURIComponent(BUZON)}`;

/**
 * Graph simulado sobre MockAgent: lista mensajes, lista adjuntos (sin contentBytes) y entrega cada adjunto.
 * Anota cada petición y cualquier PATCH, DELETE o POST al buzón (que nunca debería haber).
 */
export function graphFalso(mensajes: MensajeFalso[]) {
  const agente = new MockAgent();
  agente.disableNetConnect();
  const estado = {
    mensajes,
    /** Si se pone, el listado responde ese HTTP en vez de los mensajes. */
    errorListado: undefined as number | undefined,
    /** Id de un mensaje cuyos adjuntos Graph responde 403. */
    prohibidoAdjuntosDe: undefined as string | undefined,
    peticiones: [] as { metodo: string; path: string; auth: string }[],
    prohibidas: [] as string[],
    descargas: [] as string[],
    tokens: 0,
  };
  const token = agente.get('https://login.microsoftonline.com');
  token
    .intercept({ path: '/tenant-1/oauth2/v2.0/token', method: 'POST' })
    .reply((): Respuesta => {
      estado.tokens++;
      return { statusCode: 200, data: { access_token: `tok-${estado.tokens}`, expires_in: 3600 } };
    })
    .persist();
  const g = agente.get('https://graph.microsoft.com');
  g.intercept({ path: (p: string) => p.startsWith(`${BASE}/messages`), method: 'GET' })
    .reply((o): Respuesta => {
      const path = String(o.path);
      estado.peticiones.push({ metodo: 'GET', path, auth: String((o.headers as Record<string, string>).authorization) });
      const adj = /\/messages\/([^/?]+)\/attachments(?:\/([^/?]+))?/.exec(path);
      if (!adj) {
        if (estado.errorListado) return { statusCode: estado.errorListado, data: { error: 'x' } };
        return { statusCode: 200, data: { value: estado.mensajes.map((m) => ({ id: m.id, internetMessageId: `<${m.id}@x>`, subject: 'Factura', receivedDateTime: m.recibido, from: m.de === null ? null : { emailAddress: { address: m.de ?? 'proveedor@pena.cl' } } })) } };
      }
      if (estado.prohibidoAdjuntosDe && encodeURIComponent(estado.prohibidoAdjuntosDe) === adj[1]) return { statusCode: 403, data: {} };
      const m = estado.mensajes.find((x) => encodeURIComponent(x.id) === adj[1]);
      if (!m) return { statusCode: 404, data: {} };
      if (!adj[2]) return { statusCode: 200, data: { value: m.adjuntos.map((a) => ({ '@odata.type': a.odata ?? '#microsoft.graph.fileAttachment', id: a.id, name: a.nombre, contentType: a.tipo ?? 'application/xml', size: a.tamano ?? a.bytes.length })) } };
      const a = m.adjuntos.find((x) => encodeURIComponent(x.id) === adj[2]);
      if (!a) return { statusCode: 404, data: {} };
      estado.descargas.push(a.id);
      return { statusCode: 200, data: { '@odata.type': '#microsoft.graph.fileAttachment', id: a.id, name: a.nombre, ...(a.sinContenido ? {} : { contentBytes: a.bytes.toString('base64') }) } };
    })
    .persist();
  for (const metodo of ['PATCH', 'DELETE', 'POST', 'PUT'] as const) {
    g.intercept({ path: () => true, method: metodo })
      .reply((o): Respuesta => {
        estado.prohibidas.push(`${metodo} ${String(o.path)}`);
        return { statusCode: 200, data: {} };
      })
      .persist();
  }
  return { agente, estado };
}
