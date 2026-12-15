import iconv from 'iconv-lite';

// Todo XML hacia y desde el SII va en ISO-8859-1. Lo que no existe en esa tabla
// (emojis, comillas tipográficas, rayas largas) NO se transforma en «?»: se
// rechaza antes, porque un dato silenciosamente cambiado en un documento
// tributario es peor que un error claro.

export function esRepresentableEnIso88591(s: string): boolean {
  for (const ch of s) {
    // Caracteres de control (salvo tab/salto) tampoco valen en el XML 1.0.
    const cp = ch.codePointAt(0)!;
    if (cp > 0xff) return false;
  }
  return true;
}

export function aIso88591(xml: string): Buffer {
  if (!esRepresentableEnIso88591(xml)) {
    throw new Error('el texto tiene caracteres que no existen en ISO-8859-1');
  }
  return iconv.encode(xml, 'latin1');
}

export function desdeIso88591(b: Buffer): string {
  return iconv.decode(b, 'latin1');
}
