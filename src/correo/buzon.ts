import { request } from 'undici';
import type { OpcionesHttp } from '../sii/soap';
import { MAX_BYTES_ENVIO } from '../recepcion/leer-envio';
import { crearTokenGraph, ErrorGraph, segundosDeReintento, type ConfigGraph } from './graph';

// ErrorGraph vive en graph.ts (lo lanzan también el envío y el token); se re-exporta para quien ya lo importaba de acá.
export { ErrorGraph };

// Lectura del buzón de recepción por Microsoft Graph (client credentials, permiso Mail.Read de aplicación
// acotado a este buzón con una política de acceso de aplicación; ver docs/configuracion.md). Es SOLO lectura:
// jamás se marca leído, se mueve ni se borra un correo (no hay PATCH, DELETE ni POST en este módulo).
// Docs: learn.microsoft.com/graph/api/user-list-messages y learn.microsoft.com/graph/api/message-list-attachments

const RAIZ = 'https://graph.microsoft.com';
const URL_BUZON = (buzon: string) => `${RAIZ}/v1.0/users/${encodeURIComponent(buzon)}`;
const POR_PAGINA = 50;
// Topes contra un servidor (o un buzón) que no termina nunca de paginar.
const MAX_PAGINAS = 200;
const MAX_PAGINAS_ADJUNTOS = 5;
const MAX_CUERPO_LISTA = 4 * 1024 * 1024;

export interface MensajeBuzon {
  /** Id inmutable de Graph (no cambia si alguien mueve el correo de carpeta). */
  id: string;
  internetMessageId: string;
  /** Dirección del remitente en minúsculas; vacía si el mensaje no trae `from` (un borrador, por ejemplo). */
  remitente: string;
  asunto: string;
  recibidoEl: Date;
}

export interface AdjuntoBuzon {
  id: string;
  nombre: string;
  tipo: string;
  /** Lo que dice Graph; es una pista, no una garantía (el contenido se vuelve a medir al bajarlo). */
  tamano: number;
  /** Baja el contenido recién ahora: así un adjunto enorme o irrelevante nunca se carga en memoria. */
  contenido(): Promise<Buffer>;
}

export interface Buzon {
  /** Dirección del buzón (para no leer lo que nosotros mismos enviamos). */
  direccion: string;
  /** Correos con adjuntos recibidos desde `desde`, del más antiguo al más nuevo. */
  listarDesde(desde: Date): AsyncIterable<MensajeBuzon>;
  /** Solo los adjuntos de archivo (`fileAttachment`); el contenido se baja aparte, con `contenido()`. */
  adjuntos(mensajeId: string): Promise<AdjuntoBuzon[]>;
}

/**
 * Graph SÍ respondió, pero con algo inservible para ESTE mensaje (no es JSON, falta `contentBytes`, un enlace a otro
 * host). No es una caída de Graph: reintentar no lo arregla, así que el trabajo lo trata como falla del correo
 * (`error` con alerta) y sigue con el resto, en vez de cortar la vuelta y trabarse siempre en el mismo correo.
 */
export class RespuestaInvalidaGraph extends ErrorGraph {
  constructor(mensaje: string) {
    super(mensaje, 0);
    this.name = 'RespuestaInvalidaGraph';
  }
}

/** La respuesta pasó del tope de bytes: Graph declaró un tamaño menor al real, o el archivo es enorme. No es una falla de Graph. */
export class RespuestaDemasiadoGrande extends ErrorGraph {
  constructor(tope: number) {
    super(`la respuesta de Graph pasa de ${tope} bytes`, 0);
    this.name = 'RespuestaDemasiadoGrande';
  }
}

interface RespuestaMensajes {
  value?: { id?: string; internetMessageId?: string; subject?: string; receivedDateTime?: string; from?: { emailAddress?: { address?: string } } | null }[];
  '@odata.nextLink'?: string;
}
interface RespuestaAdjuntos {
  value?: { id?: string; name?: string; contentType?: string; size?: number; '@odata.type'?: string }[];
  '@odata.nextLink'?: string;
}

/** Lee el cuerpo con un tope: un servidor que manda de más no agota la memoria del worker. */
async function leerConTope(cuerpo: AsyncIterable<Buffer | Uint8Array>, tope: number): Promise<string> {
  const trozos: Buffer[] = [];
  let total = 0;
  for await (const t of cuerpo) {
    total += t.length;
    if (total > tope) throw new RespuestaDemasiadoGrande(tope);
    trozos.push(Buffer.from(t));
  }
  return Buffer.concat(trozos).toString('utf8');
}

export function crearBuzon(cfg: ConfigGraph & { buzon: string }, opts: OpcionesHttp & { ahora?: () => number; maxBytesAdjunto?: number } = {}): Buzon {
  const token = crearTokenGraph(cfg, opts);
  const base = URL_BUZON(cfg.buzon);

  async function obtener(url: string, tope: number): Promise<unknown> {
    // Un siguiente enlace solo se sigue si es de Graph: el token nunca debe viajar a otro host.
    if (new URL(url).origin !== RAIZ) throw new RespuestaInvalidaGraph('Graph devolvió un enlace a otro host');
    for (let intento = 0; ; intento++) {
      let res;
      try {
        res = await request(url, {
          method: 'GET',
          dispatcher: opts.dispatcher,
          // ImmutableId: el id del mensaje no cambia aunque lo muevan de carpeta (si no, se reprocesaría).
          headers: { authorization: `Bearer ${await token.obtener()}`, prefer: 'IdType="ImmutableId"' },
          headersTimeout: opts.timeoutMs ?? 30_000,
          bodyTimeout: opts.timeoutMs ?? 30_000,
        });
      } catch (e) {
        if (e instanceof ErrorGraph) throw e;
        throw new ErrorGraph(`Graph no respondió: ${e instanceof Error ? e.message : 'error de red'}`, 0);
      }
      if (res.statusCode === 401 && intento === 0) {
        // Token revocado o vencido antes de tiempo: se pide otro y se reintenta una sola vez.
        await res.body.dump();
        token.invalidar();
        continue;
      }
      if (res.statusCode !== 200) {
        await res.body.dump();
        throw new ErrorGraph(`Graph respondió HTTP ${res.statusCode}`, res.statusCode, segundosDeReintento(res.headers['retry-after']));
      }
      let texto: string;
      try {
        texto = await leerConTope(res.body, tope);
      } catch (e) {
        if (e instanceof ErrorGraph) throw e;
        // Un corte de red o un timeout a mitad del cuerpo: Graph no «respondió algo inservible», se reintenta.
        throw new ErrorGraph(`Graph cortó la respuesta: ${e instanceof Error ? e.message : 'error de red'}`, 0);
      }
      try {
        return JSON.parse(texto);
      } catch (e) {
        // Solo un cuerpo que de verdad no es JSON es una respuesta inválida (reintentar no la arregla).
        if (e instanceof SyntaxError) throw new RespuestaInvalidaGraph('Graph respondió algo que no es JSON');
        throw e;
      }
    }
  }

  async function* listarDesde(desde: Date): AsyncGenerator<MensajeBuzon> {
    // receivedDateTime va PRIMERO en el filtro: Graph exige que lo ordenado aparezca en $filter antes que
    // cualquier otra propiedad (si no, «InefficientFilter»).
    // VERIFICAR: probar contra el buzón real; la regla está en learn.microsoft.com/graph/api/user-list-messages.
    const filtro = `receivedDateTime ge ${desde.toISOString()} and hasAttachments eq true`;
    let url: string | undefined =
      `${base}/messages?$filter=${encodeURIComponent(filtro)}&$select=id,internetMessageId,from,subject,receivedDateTime&$orderby=receivedDateTime&$top=${POR_PAGINA}`;
    for (let pagina = 0; url && pagina < MAX_PAGINAS; pagina++) {
      const r = (await obtener(url, MAX_CUERPO_LISTA)) as RespuestaMensajes;
      for (const m of r.value ?? []) {
        const recibido = m.receivedDateTime ? new Date(m.receivedDateTime) : null;
        // Sin id o sin fecha no hay cómo recordar que ya se revisó: se salta.
        if (!m.id || !recibido || Number.isNaN(recibido.getTime())) continue;
        yield {
          id: m.id,
          internetMessageId: m.internetMessageId ?? '',
          remitente: (m.from?.emailAddress?.address ?? '').trim().toLowerCase(),
          asunto: m.subject ?? '',
          recibidoEl: recibido,
        };
      }
      url = r['@odata.nextLink'];
    }
  }

  async function adjuntos(mensajeId: string): Promise<AdjuntoBuzon[]> {
    const lista: AdjuntoBuzon[] = [];
    const urlMensaje = `${base}/messages/${encodeURIComponent(mensajeId)}/attachments`;
    // Sin contentBytes en la lista: se pide aparte solo el que interesa (ver `contenido`).
    let url: string | undefined = `${urlMensaje}?$select=id,name,contentType,size`;
    for (let pagina = 0; url && pagina < MAX_PAGINAS_ADJUNTOS; pagina++) {
      const r = (await obtener(url, MAX_CUERPO_LISTA)) as RespuestaAdjuntos;
      for (const a of r.value ?? []) {
        // Solo archivos: los correos adjuntos (itemAttachment) y las referencias no traen bytes que leer.
        if (a['@odata.type'] !== '#microsoft.graph.fileAttachment' || !a.id) continue;
        const id = a.id;
        lista.push({
          id,
          nombre: a.name ?? '',
          tipo: (a.contentType ?? '').toLowerCase(),
          tamano: typeof a.size === 'number' ? a.size : 0,
          contenido: async () => {
            // El base64 mide 4/3 del archivo: se corta la lectura apenas pasa del tope, antes de decodificar nada.
            const tope = Math.ceil(((opts.maxBytesAdjunto ?? MAX_BYTES_ENVIO) * 4) / 3) + 4096;
            const d = (await obtener(`${urlMensaje}/${encodeURIComponent(id)}`, tope)) as { contentBytes?: string };
            if (typeof d.contentBytes !== 'string') throw new RespuestaInvalidaGraph('el adjunto no trae contentBytes');
            return Buffer.from(d.contentBytes, 'base64');
          },
        });
      }
      url = r['@odata.nextLink'];
    }
    return lista;
  }

  return { direccion: cfg.buzon.toLowerCase(), listarDesde, adjuntos };
}
