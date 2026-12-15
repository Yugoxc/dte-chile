import type { Element } from '@xmldom/xmldom';
import { desdeIso88591, aIso88591 } from '../sii/codificacion';
import { validarContraXsd } from '../sii/validar-xsd';
import {
  candidatosDd,
  contarIds,
  CUERPOS_DTE,
  hijo,
  hijos,
  parsearDom,
  ruta,
  serializarNodo,
  tedDeCuerpo,
  verificarFirmaXml,
  verificarTedEnNodo,
} from '../sii/verificar-firma';

export interface DteLeido {
  id: string;
  tipo: number;
  folio: number;
  fechaEmision: string; // AAAA-MM-DD
  rutEmisor: string;
  razonSocialEmisor: string;
  rutReceptor: string;
  /** Los montos de un documento ajeno son BigInt: no se puede rechazar lo que otro emitió. */
  montoNeto: bigint | null;
  montoExento: bigint | null;
  montoIva: bigint | null;
  montoTotal: bigint;
  /** La firma del <Documento> verifica con el certificado de su propio KeyInfo. */
  firmaOk: boolean;
  /** El FRMT del timbre verifica con el CAF del DD y el DD coincide con el encabezado. */
  tedOk: boolean;
  /**
   * El <DTE> serializado desde el DOM que se leyó, con los namespaces del sobre declarados en su raíz:
   * es autónomo (su firma verifica suelto) y es exactamente el nodo del que salen los campos de arriba.
   * Los bytes pueden diferir del original (comillas, orden de espacios), el contenido no.
   */
  xml: string;
}

export interface EnvioLeido {
  setId: string;
  rutEmisor: string;
  rutEnvia: string;
  rutReceptor: string;
  fechaFirma: string;
  /** `NroResol` de la carátula: 0 es un envío de certificación; null si falta o no es un entero. */
  numeroResolucion: number | null;
  firmaSetOk: boolean;
  esquemaOk: boolean;
  erroresEsquema: string[];
  dtes: DteLeido[];
}

// Topes para entrada no confiable (el buzón recibe lo que quiera mandar cualquiera). Parsear y firmar
// es síncrono y bloquea el worker: un envío legítimo de pocos cientos de DTE cabe de sobra. El lector del
// buzón reusa estas constantes para descartar el adjunto antes de bajarlo entero.
export const MAX_BYTES_ENVIO = 5 * 1024 * 1024;
export const MAX_DTES_ENVIO = 500;

/** El XML no parsea, está cortado o no es un EnvioDTE: no hay nada que responderle al emisor sino «ilegible». */
export class ErrorEnvioIlegible extends Error {
  /**
   * Por qué no se pudo leer. El buzón decide con esto si responde algo:
   *  - `no_parsea`: el XML no se puede leer (cortado, mal formado).
   *  - `no_es_envio`: es un XML bien formado, pero su raíz no es EnvioDTE (no es para nosotros).
   *  - `tamano`: pasa los topes de bytes o de DTE (no se lee).
   *  - `estructura`: es un EnvioDTE al que le falta algo esencial o trae un valor imposible.
   */
  constructor(
    mensaje: string,
    readonly causa: 'no_parsea' | 'no_es_envio' | 'tamano' | 'estructura' = 'estructura',
  ) {
    super(mensaje);
    this.name = 'ErrorEnvioIlegible';
  }
}

// El SII y los emisores mandan ISO-8859-1; algunos declaran UTF-8. Sin declaración se asume la
// convención del SII (ISO-8859-1), que además decodifica cualquier secuencia de bytes.
function decodificar(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  const cabecera = buf.subarray(0, 200).toString('latin1');
  const enc = /^\s*<\?xml[^>]*\sencoding\s*=\s*["']([^"']+)["']/i.exec(cabecera)?.[1]?.toLowerCase();
  if (enc === 'utf-8' || enc === 'utf8') return buf.toString('utf8');
  return desdeIso88591(buf);
}

const texto = (desde: Element | null | undefined, ...nombres: string[]): string | undefined => {
  const e = ruta(desde, ...nombres);
  return e ? (e.textContent ?? '').trim() : undefined;
};

function monto(valor: string | undefined, campo: string, obligatorio: true): bigint;
function monto(valor: string | undefined, campo: string, obligatorio: false): bigint | null;
function monto(valor: string | undefined, campo: string, obligatorio: boolean): bigint | null {
  if (valor === undefined || valor === '') {
    if (obligatorio) throw new ErrorEnvioIlegible(`un DTE no trae ${campo}`);
    return null;
  }
  if (!/^\d{1,18}$/.test(valor)) throw new ErrorEnvioIlegible(`${campo} no es un monto válido: «${valor.slice(0, 30)}»`);
  return BigInt(valor);
}

function entero(valor: string | undefined, campo: string): number {
  if (!valor || !/^\d{1,10}$/.test(valor)) throw new ErrorEnvioIlegible(`un DTE no trae un ${campo} válido`);
  return Number(valor);
}

// El timbre debe decir lo mismo que el encabezado: el FRMT solo protege el DD, y alterar el
// MntTotal del encabezado (que es lo que se contabiliza) dejaría el timbre «válido» sin esta revisión.
function ddCoincide(ted: Element, enc: { tipo: number; folio: number; fecha: string; rutEmisor: string; rutReceptor: string; total: bigint }): boolean {
  const dds = hijos(ted, 'DD');
  if (dds.length !== 1) return false;
  const dd = dds[0];
  try {
    return (
      texto(dd, 'RE') === enc.rutEmisor &&
      Number(texto(dd, 'TD')) === enc.tipo &&
      Number(texto(dd, 'F')) === enc.folio &&
      texto(dd, 'FE') === enc.fecha &&
      texto(dd, 'RR') === enc.rutReceptor &&
      BigInt(texto(dd, 'MNT') ?? '-') === enc.total
    );
  } catch {
    return false;
  }
}

// Declaraciones de namespace (xmlns, xmlns:x) de un elemento, leídas del DOM.
function declaracionesNs(e: Element): [string, string][] {
  const r: [string, string][] = [];
  for (let i = 0; i < e.attributes.length; i++) {
    const a = e.attributes[i];
    if (a.name === 'xmlns' || a.name.startsWith('xmlns:')) r.push([a.name, a.value]);
  }
  return r;
}

/**
 * Lee un EnvioDTE recibido de otro emisor sin rechazar nada: informa qué firmas, timbres y
 * esquema verifican y deja los montos como vinieron. Decidir qué hacer con un envío defectuoso
 * (rechazarlo ante el emisor, aceptarlo con reparos) es de quien llama.
 */
export function leerEnvioDte(entrada: Buffer): EnvioLeido {
  if (entrada.length > MAX_BYTES_ENVIO) throw new ErrorEnvioIlegible(`el envío pesa más de ${MAX_BYTES_ENVIO} bytes`, 'tamano');
  const xml = decodificar(entrada);
  let doc;
  try {
    doc = parsearDom(xml);
  } catch (e) {
    throw new ErrorEnvioIlegible(e instanceof Error ? e.message : 'XML ilegible', 'no_parsea');
  }
  const raiz = doc.documentElement;
  if (!raiz || raiz.localName !== 'EnvioDTE') throw new ErrorEnvioIlegible('el XML no es un EnvioDTE', 'no_es_envio');
  const set = hijo(raiz, 'SetDTE');
  const caratula = hijo(set, 'Caratula');
  if (!set || !caratula) throw new ErrorEnvioIlegible('el EnvioDTE no trae SetDTE con carátula');

  const setId = set.getAttribute('ID') ?? '';
  const nodosDte = hijos(set, 'DTE');
  if (nodosDte.length > MAX_DTES_ENVIO) throw new ErrorEnvioIlegible(`el envío trae más de ${MAX_DTES_ENVIO} DTE`, 'tamano');

  // Cada DTE se verifica sobre SU nodo del DOM, serializado con los namespaces que hereda del sobre
  // (EnvioDTE y SetDTE): el C14N del <Documento> incluye los namespaces en alcance, así que declararlos en
  // la raíz del DTE da el mismo resultado que verificarlo dentro del sobre. Es lineal (se parsea una vez
  // y se cuenta cada ID una vez) y, sobre todo, lo verificado es exactamente el nodo que se lee: nada de
  // lo que decide una firma sale de regex sobre el texto, donde un comentario o un prefijo de namespace
  // podrían mostrar un DTE a la firma y otro a nosotros.
  const ids = contarIds(doc);
  const unico = (id: string) => id !== '' && ids.get(id) === 1;
  const nsHeredados = new Map<string, string>([...declaracionesNs(raiz), ...declaracionesNs(set)]);
  const candidatos = candidatosDd(xml);

  const dtes = nodosDte.map((nodo): DteLeido => {
    const cuerpos = CUERPOS_DTE.flatMap((n) => hijos(nodo, n));
    if (cuerpos.length !== 1) throw new ErrorEnvioIlegible('un DTE debe traer exactamente un Documento');
    const cuerpo = cuerpos[0];
    const id = cuerpo.getAttribute('ID') ?? '';
    const tipo = entero(texto(cuerpo, 'Encabezado', 'IdDoc', 'TipoDTE'), 'TipoDTE');
    const folio = entero(texto(cuerpo, 'Encabezado', 'IdDoc', 'Folio'), 'Folio');
    const fecha = texto(cuerpo, 'Encabezado', 'IdDoc', 'FchEmis') ?? '';
    const emisor = ruta(cuerpo, 'Encabezado', 'Emisor');
    const rutEmisor = texto(emisor, 'RUTEmisor') ?? '';
    const rutReceptor = texto(cuerpo, 'Encabezado', 'Receptor', 'RUTRecep') ?? '';
    const totales = ruta(cuerpo, 'Encabezado', 'Totales');
    const montoTotal = monto(texto(totales, 'MntTotal'), 'MntTotal', true);
    // Proveedores de cualquier estilo: se prueba primero SOLO con el namespace por defecto (DTE firmado aislado, sin xmlns:xsi)
    // y, si no cuadra, con todos los heredados del sobre (xmlns:xsi incluido, como firmamos nosotros). `xml` queda con la
    // variante que verificó.
    const sinXsi = serializarNodo(nodo, { extras: [...nsHeredados].filter(([n]) => n === 'xmlns') });
    const conTodos = serializarNodo(nodo, { extras: [...nsHeredados] });
    const firmaSinXsi = unico(id) && verificarFirmaXml(sinXsi, id, { idYaVerificadoUnico: true });
    const firmaConTodos = !firmaSinXsi && unico(id) && verificarFirmaXml(conTodos, id, { idYaVerificadoUnico: true });
    const xmlDte = firmaConTodos ? conTodos : sinXsi;
    const ted = tedDeCuerpo(cuerpo);
    return {
      id,
      tipo,
      folio,
      fechaEmision: fecha,
      rutEmisor,
      // Las boletas llaman RznSocEmisor a lo que el resto llama RznSoc.
      razonSocialEmisor: texto(emisor, 'RznSoc') ?? texto(emisor, 'RznSocEmisor') ?? '',
      rutReceptor,
      montoNeto: monto(texto(totales, 'MntNeto'), 'MntNeto', false),
      montoExento: monto(texto(totales, 'MntExe'), 'MntExe', false),
      montoIva: monto(texto(totales, 'IVA'), 'IVA', false),
      montoTotal,
      firmaOk: firmaSinXsi || firmaConTodos,
      tedOk: ted !== null && verificarTedEnNodo(ted, candidatos) && ddCoincide(ted, { tipo, folio, fecha, rutEmisor, rutReceptor, total: montoTotal }),
      xml: xmlDte,
    };
  });

  // xmllint recibe ISO-8859-1: se le quita la declaración original (puede decir UTF-8 sobre un
  // texto ya decodificado) y validarContraXsd antepone la suya. Si hay caracteres que no caben
  // en ISO-8859-1 el SII tampoco los acepta: queda como error de esquema, no como excepción.
  let esquema: { ok: boolean; errores: string[] };
  const sinDeclaracion = xml.replace(/^\s*<\?xml[^>]*\?>\s*/, '');
  try {
    aIso88591(sinDeclaracion);
    esquema = validarContraXsd(sinDeclaracion, 'EnvioDTE');
  } catch (e) {
    if (e instanceof Error && /ISO-8859-1/.test(e.message)) esquema = { ok: false, errores: [e.message] };
    else throw e;
  }

  return {
    setId,
    rutEmisor: texto(caratula, 'RutEmisor') ?? '',
    rutEnvia: texto(caratula, 'RutEnvia') ?? '',
    rutReceptor: texto(caratula, 'RutReceptor') ?? '',
    fechaFirma: texto(caratula, 'TmstFirmaEnv') ?? '',
    numeroResolucion: /^\d+$/.test(texto(caratula, 'NroResol') ?? '') ? Number(texto(caratula, 'NroResol')) : null,
    firmaSetOk: unico(setId) && verificarFirmaXml(xml, setId, { idYaVerificadoUnico: true }),
    esquemaOk: esquema.ok,
    erroresEsquema: esquema.errores,
    dtes,
  };
}
