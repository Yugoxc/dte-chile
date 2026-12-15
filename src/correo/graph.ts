import { request } from 'undici';
import type { OpcionesHttp } from '../sii/soap';

export interface Adjunto {
  nombre: string;
  tipo: string;
  contenido: Buffer;
}
export interface Correo {
  para: string[];
  asunto: string;
  html: string;
  adjuntos?: Adjunto[];
}
export type EnviarCorreo = (correo: Correo) => Promise<void>;

/**
 * Graph respondió con error (o no respondió). `estado` 0 = no hubo respuesta (red, timeout, corte del cuerpo).
 * 429, 5xx y 0 son pasajeros: quien lee el buzón corta la vuelta y reintenta en la siguiente SIN dar el correo por
 * fallado. `reintentarEnS` es el `Retry-After` de Graph (segundos) cuando lo mandó.
 */
export class ErrorGraph extends Error {
  constructor(
    mensaje: string,
    readonly estado: number,
    readonly reintentarEnS?: number,
  ) {
    super(mensaje);
    this.name = 'ErrorGraph';
  }
}

/** Falla de `sendMail` (no de lectura): un 404 acá es la casilla remitente, no «el correo ya no está en el buzón». */
export class ErrorEnvioGraph extends ErrorGraph {
  constructor(mensaje: string, estado: number, reintentarEnS?: number) {
    super(mensaje, estado, reintentarEnS);
    this.name = 'ErrorEnvioGraph';
  }
}

/** `Retry-After` en segundos (la forma de fecha HTTP no la manda Graph); acotado a una hora. */
export function segundosDeReintento(valor: string | string[] | undefined): number | undefined {
  const n = Number(Array.isArray(valor) ? valor[0] : valor);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 3600) : undefined;
}

export interface ConfigGraph {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  /** Casilla desde la que se envía (la app necesita permiso Mail.Send sobre ella). */
  remitente: string;
}

// Microsoft Graph, flujo client credentials (sin usuario): POST /users/{remitente}/sendMail.
// Docs: learn.microsoft.com/graph/api/user-sendmail y learn.microsoft.com/entra/identity-platform/v2-oauth2-client-creds-grant-flow
const URL_TOKEN = (tenant: string) => `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
const URL_ENVIO = (remitente: string) => `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(remitente)}/sendMail`;

/** Token de Graph (client credentials) con caché; lo comparten el envío y la lectura del buzón. */
export interface TokenGraph {
  obtener(): Promise<string>;
  /** Descarta el token en caché (Graph lo rechazó con 401): el próximo `obtener` pide otro. */
  invalidar(): void;
}

export function crearTokenGraph(cfg: Pick<ConfigGraph, 'tenantId' | 'clientId' | 'clientSecret'>, opts: OpcionesHttp & { ahora?: () => number } = {}): TokenGraph {
  const ahora = opts.ahora ?? Date.now;
  let cache: { token: string; venceMs: number } | undefined;
  return {
    invalidar: () => {
      cache = undefined;
    },
    async obtener(): Promise<string> {
      // Se renueva con un minuto de holgura para no usar uno que muere en vuelo.
      if (cache && cache.venceMs - 60_000 > ahora()) return cache.token;
      let res;
      try {
        res = await request(URL_TOKEN(cfg.tenantId), {
          method: 'POST',
          dispatcher: opts.dispatcher,
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            scope: 'https://graph.microsoft.com/.default',
          }).toString(),
        });
      } catch (e) {
        throw new ErrorGraph(`Graph: no se pudo obtener el token (${e instanceof Error ? e.message : 'error de red'})`, 0);
      }
      const cuerpo = (await res.body.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
      // Nunca se incluye el cuerpo de la respuesta en el error: no hay secretos, pero tampoco hace falta.
      if (res.statusCode !== 200 || !cuerpo.access_token) throw new ErrorGraph(`Graph: no se pudo obtener el token (HTTP ${res.statusCode})`, res.statusCode, segundosDeReintento(res.headers['retry-after']));
      cache = { token: cuerpo.access_token, venceMs: ahora() + (cuerpo.expires_in ?? 3600) * 1000 };
      return cache.token;
    },
  };
}

export function crearEnviarCorreo(cfg: ConfigGraph, opts: OpcionesHttp & { ahora?: () => number } = {}): EnviarCorreo {
  const tokenGraph = crearTokenGraph(cfg, opts);
  const token = () => tokenGraph.obtener();

  async function enviarUna(c: Correo): Promise<{ estado: number; reintentarEnS?: number }> {
    const mensaje = {
      message: {
        subject: c.asunto,
        body: { contentType: 'HTML', content: c.html },
        toRecipients: c.para.map((address) => ({ emailAddress: { address } })),
        attachments: (c.adjuntos ?? []).map((a) => ({
          '@odata.type': '#microsoft.graph.fileAttachment',
          name: a.nombre,
          contentType: a.tipo,
          contentBytes: a.contenido.toString('base64'),
        })),
      },
      saveToSentItems: true,
    };
    const autorizacion = `Bearer ${await token()}`;
    let res;
    try {
      res = await request(URL_ENVIO(cfg.remitente), {
        method: 'POST',
        dispatcher: opts.dispatcher,
        headers: { authorization: autorizacion, 'content-type': 'application/json' },
        body: JSON.stringify(mensaje),
      });
    } catch (e) {
      throw new ErrorEnvioGraph(`Graph: sendMail no respondió (${e instanceof Error ? e.message : 'error de red'})`, 0);
    }
    await res.body.dump();
    return { estado: res.statusCode, reintentarEnS: segundosDeReintento(res.headers['retry-after']) };
  }

  return async (c) => {
    if (c.para.length === 0) throw new Error('el correo no tiene destinatarios');
    let r = await enviarUna(c);
    if (r.estado === 401) {
      // Token revocado o vencido antes de tiempo: se pide otro y se reintenta una vez.
      tokenGraph.invalidar();
      r = await enviarUna(c);
    }
    // Con su estado, para que quien llama distinga lo pasajero (429, 5xx) de lo que no se arregla repitiendo.
    if (r.estado !== 202) throw new ErrorEnvioGraph(`Graph: sendMail respondió HTTP ${r.estado}`, r.estado, r.reintentarEnS);
  };
}
