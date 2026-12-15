import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// AES-256-GCM: cifra y además autentica, así que cualquier alteración del texto
// guardado (o usar otra llave) falla en vez de devolver basura.
// Formato: v1.<iv>.<tag>.<datos>, cada parte en base64url. El prefijo de versión
// deja rotar el algoritmo después sin adivinar qué hay guardado.

export class ErrorCifrado extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorCifrado';
  }
}

export function cifrar(datos: Buffer, llave: Buffer): string {
  if (llave.length !== 32) throw new ErrorCifrado('la llave debe ser de 32 bytes');
  // IV de 12 bytes aleatorio por cifrado: repetir IV con la misma llave rompe GCM.
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', llave, iv);
  const cifrado = Buffer.concat([c.update(datos), c.final()]);
  const tag = c.getAuthTag();
  return ['v1', iv, tag, cifrado].map((p) => (typeof p === 'string' ? p : p.toString('base64url'))).join('.');
}

export function descifrar(texto: string, llave: Buffer): Buffer {
  if (llave.length !== 32) throw new ErrorCifrado('la llave debe ser de 32 bytes');
  const partes = texto.split('.');
  if (partes.length !== 4 || partes[0] !== 'v1') throw new ErrorCifrado('formato de cifrado no reconocido');
  try {
    const iv = Buffer.from(partes[1], 'base64url');
    const tag = Buffer.from(partes[2], 'base64url');
    const datos = Buffer.from(partes[3], 'base64url');
    const d = createDecipheriv('aes-256-gcm', llave, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(datos), d.final()]);
  } catch {
    // Mensaje fijo: nada del contenido ni de la llave en el error.
    throw new ErrorCifrado('no se pudo descifrar (llave incorrecta o dato alterado)');
  }
}

/** Atajos para texto, que es lo que se guarda en la base. */
export function cifrarTexto(texto: string, llave: Buffer): string {
  return cifrar(Buffer.from(texto, 'utf8'), llave);
}
export function descifrarTexto(texto: string, llave: Buffer): string {
  return descifrar(texto, llave).toString('utf8');
}
