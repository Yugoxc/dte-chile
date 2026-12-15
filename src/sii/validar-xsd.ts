import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { aIso88591 } from './codificacion';

// Valida contra los XSD oficiales del SII con xmllint (libxml2). Es la misma
// validación que hace el SII al recibir el envío: lo que no pasa acá, el SII
// lo rechaza con STATUS 7 (esquema inválido).
const ESQUEMAS = {
  DTE: 'DTE_v10.xsd',
  EnvioDTE: 'EnvioDTE_v10.xsd',
  // Intercambio entre contribuyentes (respuestas al emisor y recibo de mercaderías, Ley 19.983).
  RespuestaEnvioDTE: 'RespuestaEnvioDTE_v10.xsd',
  EnvioRecibos: 'EnvioRecibos_v10.xsd',
  Recibos: 'Recibos_v10.xsd',
  // Libros de compra y venta (IECV) que piden las pruebas de certificación (src/certificacion/libros.ts).
  LibroCompraVenta: 'LibroCV_v10.xsd',
} as const;

// xmllint corre síncrono dentro del worker: una entrada patológica (un EnvioDTE de un tercero) no puede colgarlo. Pasado
// este tiempo se mata el proceso y se lanza un error; quien lee un envío ajeno lo trata como archivo ilegible.
const TIMEOUT_XMLLINT_MS = 30_000;

export function validarContraXsd(xml: string, esquema: keyof typeof ESQUEMAS, opts: { ejecutable?: string; timeoutMs?: number } = {}): { ok: boolean; errores: string[] } {
  const ruta = fileURLToPath(new URL(`../../esquemas/${ESQUEMAS[esquema]}`, import.meta.url));
  const conCabecera = xml.startsWith('<?xml') ? xml : `<?xml version="1.0" encoding="ISO-8859-1"?>\n${xml}`;
  const timeout = opts.timeoutMs ?? TIMEOUT_XMLLINT_MS;
  const r = spawnSync(opts.ejecutable ?? 'xmllint', ['--noout', '--schema', ruta, '-'], { input: aIso88591(conCabecera), encoding: 'utf8', timeout });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') throw new Error(`xmllint no terminó en ${timeout / 1000} s: se cortó y el documento se trata como ilegible`);
  if (r.error) throw new Error(`no se pudo ejecutar xmllint (¿está instalado libxml2-utils?): ${r.error.message}`);
  const errores = r.stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/validates$/.test(l) && !/fails to validate$/.test(l));
  return { ok: r.status === 0, errores };
}
