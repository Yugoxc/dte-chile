import { createPublicKey, createVerify } from 'node:crypto';
import { DOMParser, type Document, type Element, type Node } from '@xmldom/xmldom';
import { SignedXml } from 'xml-crypto';
import { aIso88591, esRepresentableEnIso88591 } from './codificacion';

const NS_DSIG = 'http://www.w3.org/2000/09/xmldsig#';

/**
 * Parsea un XML de un tercero. Se rechaza todo DOCTYPE/ENTITY: un documento tributario no los
 * lleva y no vamos a resolver entidades que arma otro (expansión de entidades, XXE). Cualquier
 * error de parseo, incluido un XML cortado, es una excepción.
 */
export function parsearDom(xml: string): Document {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('el XML trae DOCTYPE o entidades, que no se aceptan');
  const errores: string[] = [];
  const doc = new DOMParser({ onError: (nivel, mensaje) => { if (nivel !== 'warning') errores.push(mensaje); } }).parseFromString(xml, 'text/xml');
  if (errores.length > 0 || !doc || !doc.documentElement) throw new Error(`XML mal formado: ${errores[0] ?? 'sin elemento raíz'}`);
  return doc;
}

/**
 * Cuenta cuántas veces aparece cada valor de ID en el documento, en una sola pasada y sin
 * recursión (un XML hostil con miles de niveles no debe reventar la pila).
 */
export function contarIds(doc: Document): Map<string, number> {
  const cuenta = new Map<string, number>();
  const pila: Element[] = doc.documentElement ? [doc.documentElement] : [];
  while (pila.length > 0) {
    const nodo = pila.pop()!;
    for (const atributo of ['ID', 'Id', 'id']) {
      const v = nodo.getAttribute(atributo);
      if (v) cuenta.set(v, (cuenta.get(v) ?? 0) + 1);
    }
    for (let h = nodo.firstChild; h; h = h.nextSibling) if (h.nodeType === 1) pila.push(h as Element);
  }
  return cuenta;
}

/**
 * Verifica la <Signature> cuya única <Reference> apunta a `#idReferencia` (o a todo el documento,
 * URI="", si `idReferencia` es ''), con el certificado que trae su propio KeyInfo. Es lo que podemos
 * comprobar de un documento ajeno: que lo firmado no cambió desde que lo firmó quien tiene esa llave.
 * La cadena de confianza del certificado la valida el SII, no nosotros.
 *
 * Cualquier cosa rara (sin firma, ID repetido o ausente, sin certificado, XML roto) es `false`, no excepción:
 * un ID repetido se rechaza porque dejaría a la firma validar un elemento y a nosotros leer otro.
 *
 * `idYaVerificadoUnico`: quien ya contó los ID del documento completo (`contarIds`) y verifica sobre un
 * extracto (un DTE con los namespaces de sus ancestros) lo declara para no volver a contarlos.
 */
export function verificarFirmaXml(xml: string, idReferencia: string | '', opciones: { idYaVerificadoUnico?: boolean } = {}): boolean {
  try {
    const doc = parsearDom(xml);
    if (idReferencia !== '' && !opciones.idYaVerificadoUnico && contarIds(doc).get(idReferencia) !== 1) return false;
    const uriEsperada = idReferencia === '' ? '' : `#${idReferencia}`;
    const firmas = doc.getElementsByTagNameNS(NS_DSIG, 'Signature');
    for (let i = 0; i < firmas.length; i++) {
      const sig = firmas[i];
      const refs = sig.getElementsByTagNameNS(NS_DSIG, 'Reference');
      if (refs.length !== 1 || refs[0].getAttribute('URI') !== uriEsperada) continue;
      // xml-crypto por defecto no mira el KeyInfo: se le pide explícitamente que tome el X509 de ahí.
      const v = new SignedXml({ getCertFromKeyInfo: SignedXml.getCertFromKeyInfo });
      v.loadSignature(sig);
      if (v.checkSignature(xml)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// ---- Ayudas de DOM (nada de lo que importa para seguridad se saca con regex sobre el texto) ----

export function hijo(padre: Element | null | undefined, nombre: string): Element | null {
  return hijos(padre, nombre)[0] ?? null;
}

export function hijos(padre: Element | null | undefined, nombre: string): Element[] {
  const r: Element[] = [];
  if (!padre) return r;
  for (let n = padre.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && (n as Element).localName === nombre) r.push(n as Element);
  }
  return r;
}

export function ruta(desde: Element | null | undefined, ...nombres: string[]): Element | null {
  let actual = desde ?? null;
  for (const n of nombres) actual = hijo(actual, n);
  return actual;
}

/** DTE normal (Documento), de exportación (Exportaciones) o liquidación-factura (Liquidacion). */
export const CUERPOS_DTE = ['Documento', 'Exportaciones', 'Liquidacion'];

/** El único <TED> hijo del cuerpo del DTE; con cero o varios no hay timbre que confiar. */
export function tedDeCuerpo(cuerpo: Element | null | undefined): Element | null {
  const teds = hijos(cuerpo, 'TED');
  return teds.length === 1 ? teds[0] : null;
}

const escTexto = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;');
const escAtributo = (t: string) =>
  t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;').replace(/\t/g, '&#9;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;');

/**
 * Serializa un elemento del DOM tal cual está (sin comentarios ni instrucciones), iterativo para que
 * un XML hostil muy anidado no reviente la pila. A diferencia de XMLSerializer NO agrega declaraciones
 * de namespace por su cuenta: lo que sale es lo que el DOM declara más los `extras` pedidos.
 * `sinEspacios` quita el texto de solo espacios entre etiquetas (el «aplanado» del DD).
 */
export function serializarNodo(raiz: Element, opciones: { extras?: [string, string][]; sinEspacios?: boolean } = {}): string {
  const salida: string[] = [];
  const pila: (Node | string)[] = [raiz];
  while (pila.length > 0) {
    const item = pila.pop()!;
    if (typeof item === 'string') {
      salida.push(item);
      continue;
    }
    if (item.nodeType === 3 || item.nodeType === 4) {
      salida.push(escTexto(item.nodeValue ?? ''));
      continue;
    }
    if (item.nodeType !== 1) continue;
    const e = item as Element;
    const atributos: [string, string][] = [];
    for (let i = 0; i < e.attributes.length; i++) atributos.push([e.attributes[i].name, e.attributes[i].value]);
    if (e === raiz) for (const [n, v] of opciones.extras ?? []) if (!atributos.some(([x]) => x === n)) atributos.push([n, v]);
    salida.push(`<${e.nodeName}${atributos.map(([n, v]) => ` ${n}="${escAtributo(v)}"`).join('')}>`);
    pila.push(`</${e.nodeName}>`);
    let hijosNodo: Node[] = [];
    for (let h = e.firstChild; h; h = h.nextSibling) hijosNodo.push(h);
    if (opciones.sinEspacios && hijosNodo.some((h) => h.nodeType === 1)) {
      hijosNodo = hijosNodo.filter((h) => !((h.nodeType === 3 || h.nodeType === 4) && /^\s*$/.test(h.nodeValue ?? '')));
    }
    for (let i = hijosNodo.length - 1; i >= 0; i--) pila.push(hijosNodo[i]);
  }
  return salida.join('');
}

// Un envío legítimo trae un <DD> por DTE; más candidatos que esto es un documento armado para gastar CPU.
const MAX_CANDIDATOS_DD = 1000;

/**
 * Los <DD> tal como vienen escritos en el texto, indexados por su contenido (forma canónica del DOM).
 * Sirve solo para recuperar los bytes exactos que firmó el emisor (por ejemplo, `&quot;` en vez de `"`):
 * un candidato únicamente vale si es EQUIVALENTE al <DD> real del DOM, así que uno escondido en un
 * comentario no puede reemplazar al verdadero.
 */
export function candidatosDd(texto: string): Map<string, string> {
  const pool = new Map<string, string>();
  // Escaneo con indexOf y no con un regex global perezoso: cada apertura sin cierre posterior
  // haría que el regex recorra hasta el final del texto (cuadrático con un comentario lleno de
  // «<DD>»). Aquí, al primer «<DD>» sin «</DD>» después se termina, y se corta al pasar el tope.
  const crudos: string[] = [];
  let desde = 0;
  while (crudos.length <= MAX_CANDIDATOS_DD) {
    const inicio = texto.indexOf('<DD>', desde);
    if (inicio < 0) break;
    const fin = texto.indexOf('</DD>', inicio + 4);
    if (fin < 0) break;
    crudos.push(texto.slice(inicio, fin + 5));
    desde = fin + 5;
  }
  if (crudos.length > MAX_CANDIDATOS_DD) return pool;
  for (const crudo of crudos) {
    try {
      const raiz = parsearDom(crudo).documentElement;
      if (raiz) pool.set(serializarNodo(raiz, { sinEspacios: true }), crudo);
    } catch {
      // un candidato mal formado no es el DD de nadie
    }
  }
  return pool;
}

/**
 * Verifica el <TED> dado: FRMT es la firma RSA-SHA1 del <DD> con la llave PRIVADA del CAF, y la llave
 * PÚBLICA (RSAPK) viaja en el CAF que el propio DD contiene. DD, FRMT y llave salen del nodo del DOM,
 * no del texto. El SII firma el DD «aplanado» (sin espacios entre etiquetas).
 */
export function verificarTedEnNodo(ted: Element, candidatos: Map<string, string>): boolean {
  try {
    const dds = hijos(ted, 'DD');
    const frmts = hijos(ted, 'FRMT');
    if (dds.length !== 1 || frmts.length !== 1) return false;
    const dd = dds[0];
    const rsapk = ruta(dd, 'CAF', 'DA', 'RSAPK');
    const m = (ruta(rsapk, 'M')?.textContent ?? '').trim();
    const e = (ruta(rsapk, 'E')?.textContent ?? '').trim();
    const frmt = (frmts[0].textContent ?? '').replace(/\s+/g, '');
    if (!m || !e || !frmt) return false;
    const canonico = serializarNodo(dd, { sinEspacios: true });
    const crudo = candidatos.get(canonico);
    const aplanado = crudo !== undefined ? crudo.replace(/>\s+</g, '><') : canonico;
    const bytes = esRepresentableEnIso88591(aplanado) ? aIso88591(aplanado) : Buffer.from(aplanado, 'utf8');
    const llave = createPublicKey({
      key: { kty: 'RSA', n: Buffer.from(m, 'base64').toString('base64url'), e: Buffer.from(e, 'base64').toString('base64url') },
      format: 'jwk',
    });
    return createVerify('sha1').update(bytes).verify(llave, frmt, 'base64');
  } catch {
    return false;
  }
}

/**
 * Verifica el timbre de un DTE (o de un <TED> suelto). Esto prueba que el timbre no fue alterado; que
 * el CAF sea realmente del SII lo valida el SII. Cualquier cosa rara es false, nunca excepción.
 */
export function verificarTed(dteXml: string): boolean {
  try {
    const raiz = parsearDom(dteXml).documentElement;
    if (!raiz) return false;
    let ted: Element | null;
    if (raiz.localName === 'TED') ted = raiz;
    else {
      const cuerpos = CUERPOS_DTE.includes(raiz.localName ?? '') ? [raiz] : CUERPOS_DTE.flatMap((n) => hijos(raiz, n));
      ted = cuerpos.length === 1 ? tedDeCuerpo(cuerpos[0]) : null;
    }
    return ted !== null && verificarTedEnNodo(ted, candidatosDd(dteXml));
  } catch {
    return false;
  }
}
