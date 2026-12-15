// Utilidades de serialización XML con control total de la salida: el timbre y la
// firma dependen de bytes exactos. `el` no mete espacios entre etiquetas; los saltos
// de línea (el SII rechaza líneas de 4090+ caracteres) los ponen `elLn`/`unirLineas`
// y `firmarReferencia`, siempre ANTES de firmar lo que los contiene.

/** Escapa texto como lo hace C14N, para que lo firmado coincida con lo canonicalizado. */
export function escaparTexto(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function el(nombre: string, contenido: string | number | undefined | null | (string | undefined | null)[]): string {
  if (contenido === undefined || contenido === null) return '';
  const interior = Array.isArray(contenido) ? contenido.filter((x): x is string => !!x).join('') : escaparTexto(String(contenido));
  if (Array.isArray(contenido) && interior === '') return '';
  return `<${nombre}>${interior}</${nombre}>`;
}

/** Elemento cuyo contenido ya es XML (no se vuelve a escapar). */
export function elXml(nombre: string, xmlInterior: string): string {
  return `<${nombre}>${xmlInterior}</${nombre}>`;
}

/**
 * Como `el`, pero con un salto de línea (LF) entre la etiqueta y cada hijo: `<a>\n<b>…</b>\n<c>…</c>\n</a>`.
 * Solo para contenido de elementos (nunca texto) y nunca dentro de <TED> ni de <SignedInfo>, que se firman
 * byte a byte. Los hijos son XML ya armado (una línea cada uno).
 */
export function elLn(nombre: string, hijos: (string | undefined | null)[]): string {
  const interior = unirLineas(hijos);
  return interior === '' ? '' : `<${nombre}>\n${interior}\n</${nombre}>`;
}

/** Une con LF los fragmentos de XML no vacíos. */
export function unirLineas(partes: (string | undefined | null)[]): string {
  return partes.filter((x): x is string => !!x).join('\n');
}

/** Largo de la línea más larga del XML (separadas por LF). */
export function lineaMasLarga(xml: string): number {
  let max = 0;
  for (const l of xml.split('\n')) if (l.length > max) max = l.length;
  return max;
}

// El SII rechaza el envío entero («RSC – Rechazado por Error en Schema, ENV-3-0 CHR-00002: Line too long (4090)»)
// si alguna línea llega a 4090 caracteres. Se corta con holgura en 4000.
export const MAX_LARGO_LINEA = 4000;

/** Falla si alguna línea del XML pasa de `max` caracteres: se llama sobre el XML final, el que se sube o envía. */
export function asegurarLineasCortas(xml: string, max: number = MAX_LARGO_LINEA): void {
  const l = lineaMasLarga(xml);
  if (l > max) throw new Error(`el XML tiene una línea de ${l} caracteres (el SII rechaza las de 4090 o más): faltan saltos de línea`);
}

/** AAAA-MM-DDTHH:MI:SS en hora de Chile, como pide el SII para TSTED y TmstFirma. */
export function fechaHoraChile(d: Date): string {
  const partes = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(d);
  return partes.replace(' ', 'T');
}

/** Número sin notación científica ni ceros de más (hasta 6 decimales). */
export function numero(n: number): string {
  return String(Number(n.toFixed(6)));
}
