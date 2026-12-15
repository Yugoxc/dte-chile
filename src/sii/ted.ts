import { createSign } from 'node:crypto';
import { aIso88591 } from './codificacion';
import type { CafLeido } from './caf';
import { escaparTexto, fechaHoraChile } from './xml';

export interface DatosTed {
  rutEmisor: string;
  tipo: number;
  folio: number;
  fechaEmision: string; // AAAA-MM-DD
  rutReceptor: string;
  razonSocialReceptor: string;
  montoTotal: number;
  primerItem: string;
  timbradoEl: Date;
}

// Largo máximo de RSR e IT1 en el timbre (formato DTE y XSD: 40 caracteres).
const MAX_TED = 40;

/**
 * Timbre electrónico: <TED><DD>…</DD><FRMT>firma</FRMT></TED>. El <DD> se firma
 * con la llave PRIVADA del CAF (RSA-SHA1) en ISO-8859-1 y sin espacios entre
 * etiquetas: el SII (y quien escanee el PDF417) reconstruye exactamente esos bytes.
 */
export function generarTed(dd: DatosTed, caf: CafLeido): string {
  const cuerpo =
    `<RE>${dd.rutEmisor}</RE><TD>${dd.tipo}</TD><F>${dd.folio}</F><FE>${dd.fechaEmision}</FE>` +
    `<RR>${dd.rutReceptor}</RR><RSR>${escaparTexto(dd.razonSocialReceptor.slice(0, MAX_TED))}</RSR>` +
    `<MNT>${dd.montoTotal}</MNT><IT1>${escaparTexto(dd.primerItem.slice(0, MAX_TED))}</IT1>` +
    `${caf.nodoCafXml}<TSTED>${fechaHoraChile(dd.timbradoEl)}</TSTED>`;
  const ddXml = `<DD>${cuerpo}</DD>`;
  const firma = createSign('sha1').update(aIso88591(ddXml)).sign(caf.llavePrivadaPem, 'base64');
  return `<TED version="1.0">${ddXml}<FRMT algoritmo="SHA1withRSA">${firma}</FRMT></TED>`;
}
