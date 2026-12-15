import { urlReclamos, type Ambiente } from './ambientes';
import { ErrorSii } from './errores';
import { llamarSoapEstructurado, type OpcionesHttp } from './soap';
import { separarRut } from '../rut';

// Servicio web «Registro de Aceptación o Reclamo de un DTE» del SII. A diferencia de los servicios .jws del
// resto del módulo es JAX-WS rpc/literal: el retorno viene como elementos anidados (`respuestaTo`), no como un
// string con XML escapado, por eso se llama con `llamarSoapEstructurado`. Se autentica con la cookie TOKEN de la
// misma semilla/token del ambiente; el certificado nunca viaja en el sobre.
// Fuente: WSDL y esquema bajados de ws1.sii.cl (ws1.wsdl y r2.xsd).

// El namespace es el del WSDL (`…diii.sdi.sii.cl`): en rpc/literal el servidor despacha por {namespace}operación,
// así que uno equivocado da una falla SOAP que parece un error pasajero.
const NAMESPACE = 'http://ws.registroreclamodte.diii.sdi.sii.cl';

// Métodos y partes (rutEmisor, dvEmisor, tipoDoc, folio, accionDoc) tal como los declara el WSDL.
const METODO_ACCION = 'ingresarAceptacionReclamoDoc';
const METODO_FECHA = 'consultarFechaRecepcionSii';
const METODO_EVENTOS = 'listarEventosHistDoc';

// VERIFICAR: códigos de respuesta de ingresarAceptacionReclamoDoc (`codResp`, int). El WSDL no los define: solo el
// 0 está asegurado; los demás son provisionales hasta contrastarlos con respuestas reales de certificación. Todo
// error que nace de un código distinto de 0 lleva `provisional: true`: quien consume esto debe pedir confirmación humana
// y no cerrar el caso como definitivo. Al confirmar un código en certificación, agregarlo a CODIGOS_CONFIRMADOS.
const COD_REGISTRADO = 0;
const CODIGOS_CONFIRMADOS = new Set<number>([COD_REGISTRADO]);
const COD_YA_TIENE_ACCION = new Set([7]);
const COD_FUERA_DE_PLAZO = new Set([8]);
const COD_NO_EXISTE = new Set([5]);

/**
 * ACD acepta el contenido; RCD lo reclama; ERM otorga recibo de mercaderías o servicios; RFP reclama por falta
 * parcial de mercaderías; RFT por falta total.
 */
export type AccionSii = 'ACD' | 'RCD' | 'ERM' | 'RFP' | 'RFT';

export interface DocumentoSii {
  emisorRut: string;
  tipo: number;
  folio: number;
}

export interface ResultadoAccion {
  codigo: number;
  descripcion: string;
}

export interface EventoSii {
  /** Código del evento (ACD, RCD, ERM, RFP, RFT, y los que el SII agregue: se devuelve tal cual). */
  accion: string;
  fecha: Date;
}

// ---- Fechas en hora de Chile ----

// VERIFICAR: formato de las fechas del servicio. Se asume «dd-mm-aaaa hh:mm:ss» (con «/» también) y se acepta
// «aaaa-mm-ddThh:mm:ss» sin zona; el SII entrega hora de Chile, sin zona ni offset.
const FECHA_DMA = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const FECHA_AMD = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;

const PARTES_CHILE = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Santiago',
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/** Desfase de Chile respecto de UTC en el instante dado (negativo: Chile va atrás de UTC), en ms. */
function desfaseChile(instanteMs: number): number {
  const p: Record<string, number> = {};
  for (const x of PARTES_CHILE.formatToParts(new Date(instanteMs))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  const comoUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return comoUtc - Math.floor(instanteMs / 1000) * 1000;
}

/**
 * Convierte una fecha-hora de reloj chileno (America/Santiago, con sus cambios de hora) en el instante real.
 * Se hace explícito porque `new Date('…')` sin zona usaría la del servidor, que en el VPS es UTC. En el cambio
 * de hora de otoño la misma hora ocurre dos veces: se toma la primera; en el de primavera la hora que no existe
 * se corre hacia adelante. Devuelve null si el texto no es una fecha válida.
 */
export function fechaDeChile(texto: string): Date | null {
  const t = texto.trim();
  const dma = FECHA_DMA.exec(t);
  const amd = dma ? null : FECHA_AMD.exec(t);
  if (!dma && !amd) return null;
  const g = (dma ?? amd) as RegExpExecArray;
  const [dia, mes, anio] = dma ? [Number(g[1]), Number(g[2]), Number(g[3])] : [Number(g[3]), Number(g[2]), Number(g[1])];
  const [h, mi, s] = [Number(g[4] ?? 0), Number(g[5] ?? 0), Number(g[6] ?? 0)];
  if (h > 23 || mi > 59 || s > 59) return null;
  const reloj = Date.UTC(anio, mes - 1, dia, h, mi, s);
  const c = new Date(reloj);
  // Date.UTC corrige las fechas que no existen (31-02 → 03-03): se comprueba que no haya corrido.
  if (c.getUTCFullYear() !== anio || c.getUTCMonth() !== mes - 1 || c.getUTCDate() !== dia) return null;
  // El desfase depende del instante, que es lo que buscamos: se prueba con los dos desfases posibles del día y se
  // quedan los candidatos que, vistos en Chile, marcan la misma hora; si hay dos (hora repetida) gana el primero.
  const candidatos = new Set([reloj - desfaseChile(reloj - 24 * 3_600_000), reloj - desfaseChile(reloj + 24 * 3_600_000)]);
  const validos = [...candidatos].filter((u) => u + desfaseChile(u) === reloj).sort((a, b) => a - b);
  // Sin candidato válido la hora no existe (salto de primavera): se usa el desfase de antes del salto.
  return new Date(validos[0] ?? reloj - desfaseChile(reloj - 24 * 3_600_000));
}

// ---- Llamadas ----

function paramsDoc(doc: DocumentoSii): Record<string, string> {
  const { cuerpo, dv } = separarRut(doc.emisorRut);
  return { rutEmisor: cuerpo, dvEmisor: dv, tipoDoc: String(doc.tipo), folio: String(doc.folio) };
}

function texto(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function objeto(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

/** Registra la acción (aceptar, reclamar, recibo de mercaderías…) del receptor sobre un DTE recibido. */
export async function registrarAccion(
  a: Ambiente,
  token: string,
  doc: DocumentoSii,
  accion: AccionSii,
  opts: OpcionesHttp = {},
): Promise<ResultadoAccion> {
  const ret = objeto(
    await llamarSoapEstructurado(urlReclamos(a), NAMESPACE, METODO_ACCION, { ...paramsDoc(doc), accionDoc: accion }, { ...opts, cookieToken: token }),
  );
  const crudo = texto(ret.codResp);
  const descripcion = texto(ret.descResp);
  if (!/^-?\d+$/.test(crudo)) throw new ErrorSii('respuesta del registro de aceptación/reclamo ilegible', 'RESPUESTA', true);
  const codigo = Number(crudo);
  if (codigo === COD_REGISTRADO) return { codigo, descripcion };
  const detalle = descripcion ? `: ${descripcion}` : '';
  const provisional = !CODIGOS_CONFIRMADOS.has(codigo);
  // Los tres veredictos del documento no cambian por repetir la llamada (no se reintentan), pero mientras su código
  // no esté confirmado (`provisional`) tampoco son un cierre seguro: los atiende una persona.
  if (COD_YA_TIENE_ACCION.has(codigo)) throw new ErrorSii(`el documento ya tiene una acción registrada (código ${codigo})${detalle}`, 'YA_TIENE_ACCION', false, provisional);
  if (COD_FUERA_DE_PLAZO.has(codigo)) throw new ErrorSii(`fuera del plazo para registrar la acción (código ${codigo})${detalle}`, 'FUERA_DE_PLAZO', false, provisional);
  if (COD_NO_EXISTE.has(codigo)) throw new ErrorSii(`el documento no existe en el SII (código ${codigo})${detalle}`, 'NO_EXISTE', false, provisional);
  // Cualquier otro código no se interpreta: se reintenta y el código y la glosa quedan a la vista.
  throw new ErrorSii(`registro de aceptación/reclamo con código ${codigo}${detalle}`, `REGISTRO_${codigo}`, true, provisional);
}

/**
 * Fecha en que el SII recibió el documento (desde ahí corren los 8 días del reclamo), o null si el SII no la tiene
 * (respuesta vacía). Una respuesta que no es fecha ni vacía es un error reintentable: jamás se inventa un plazo.
 */
export async function consultarFechaRecepcion(a: Ambiente, token: string, doc: DocumentoSii, opts: OpcionesHttp = {}): Promise<Date | null> {
  const ret = await llamarSoapEstructurado(urlReclamos(a), NAMESPACE, METODO_FECHA, paramsDoc(doc), { ...opts, cookieToken: token });
  // El WSDL declara el retorno como xsd:string: la fecha como texto.
  if (typeof ret !== 'string') throw new ErrorSii('respuesta de fecha de recepción ilegible', 'RESPUESTA', true);
  const crudo = ret.trim();
  if (crudo === '') return null;
  const fecha = fechaDeChile(crudo);
  if (!fecha) throw new ErrorSii(`fecha de recepción ilegible en la respuesta del SII: «${crudo.slice(0, 60)}»`, 'RESPUESTA', true);
  return fecha;
}

/** Historial de acciones registradas sobre el documento, tal como las devuelve el SII (sin ordenar). */
export async function listarEventos(a: Ambiente, token: string, doc: DocumentoSii, opts: OpcionesHttp = {}): Promise<EventoSii[]> {
  const ret = objeto(await llamarSoapEstructurado(urlReclamos(a), NAMESPACE, METODO_EVENTOS, paramsDoc(doc), { ...opts, cookieToken: token }));
  const crudo = texto(ret.codResp);
  // Sin codResp no se sabe si el SII contestó bien: es un error, igual que en registrarAccion.
  if (!/^-?\d+$/.test(crudo)) throw new ErrorSii('respuesta del historial de eventos ilegible', 'RESPUESTA', true);
  // VERIFICAR: si el SII usa un código distinto de 0 para «sin eventos». Hasta saberlo, un código ≠ 0 es un error
  // reintentable (y provisional) y no una lista vacía: confundirlo con «sin acciones» haría creer que el documento
  // está sin tocar.
  if (Number(crudo) !== 0) throw new ErrorSii(`historial de eventos con código ${crudo}: ${texto(ret.descResp)}`.trim(), `EVENTOS_${crudo}`, true, true);
  const lista = ret.listaEventosDoc;
  // Con un solo evento el parser entrega un objeto y no una lista.
  const items = Array.isArray(lista) ? lista : lista === undefined ? [] : [lista];
  // `listaEventosDoc` es nillable en el esquema: una entrada nil (vacía una vez parseada) se salta.
  return items.filter((it) => it !== '' && it !== null).map((it) => {
    const e = objeto(it);
    const accion = texto(e.codEvento);
    const fecha = fechaDeChile(texto(e.fechaEvento));
    if (!accion || !fecha) throw new ErrorSii('evento del historial ilegible en la respuesta del SII', 'RESPUESTA', true);
    return { accion, fecha };
  });
}
