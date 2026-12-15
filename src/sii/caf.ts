import { createPublicKey, createPrivateKey } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { normalizarRut } from '../rut';

// El CAF (Código de Autorización de Folios) lo entrega el SII: un XML con el
// rango autorizado, la llave pública para validar y, dentro de <RSASK>, la
// llave PRIVADA con la que se firma el timbre (TED) de cada documento.
// Esa llave jamás se loguea ni sale de la API.

export const TIPOS_DTE_PERMITIDOS = [33, 34, 46, 56, 61] as const;

export interface CafLeido {
  rutEmisor: string;
  razonSocial: string;
  tipo: number;
  desde: number;
  hasta: number;
  autorizadoEl: string; // AAAA-MM-DD
  llavePrivadaPem: string;
  llavePublicaPem: string;
  /** Nodo <CAF>…</CAF> tal cual va dentro del <DD> del timbre (sin espacios entre etiquetas). */
  nodoCafXml: string;
}

export class ErrorCaf extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorCaf';
  }
}

const parser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: true });

interface ArbolCaf {
  AUTORIZACION?: {
    CAF?: { DA?: { RE?: string; RS?: string; TD?: string; RNG?: { D?: string; H?: string }; FA?: string; RSAPK?: { M?: string; E?: string } } };
    RSASK?: string;
    RSAPUBK?: string;
  };
}

export function leerCaf(xml: string): CafLeido {
  const arbol = parser.parse(xml) as ArbolCaf;
  const aut = arbol.AUTORIZACION;
  const da = aut?.CAF?.DA;
  if (!aut || !da || !da.RE || !da.TD || !da.RNG?.D || !da.RNG.H || !da.FA || !da.RSAPK?.M || !da.RSAPK.E || !aut.RSASK || !aut.RSAPUBK) {
    throw new ErrorCaf('el archivo no tiene la estructura de un CAF del SII');
  }
  const tipo = Number(da.TD);
  const desde = Number(da.RNG.D);
  const hasta = Number(da.RNG.H);
  if (!Number.isInteger(tipo) || !Number.isInteger(desde) || !Number.isInteger(hasta) || desde < 1 || hasta < desde) {
    throw new ErrorCaf('el rango de folios del CAF es inválido');
  }
  const nodo = /<CAF[\s>][\s\S]*?<\/CAF>/.exec(xml)?.[0];
  if (!nodo) throw new ErrorCaf('no se encontró el nodo CAF');

  const llavePrivadaPem = aut.RSASK.trim();
  const llavePublicaPem = aut.RSAPUBK.trim();
  // La llave privada debe corresponder a la pública del CAF: si no, todos los
  // timbres saldrían inválidos y el SII rechazaría cada documento.
  try {
    const pub = createPublicKey(createPrivateKey(llavePrivadaPem)).export({ format: 'jwk' });
    const pubCaf = createPublicKey(llavePublicaPem).export({ format: 'jwk' });
    const moduloCaf = Buffer.from(da.RSAPK.M, 'base64').toString('base64url');
    if (pub.n !== pubCaf.n || pub.n !== moduloCaf) throw new Error('no coincide');
  } catch {
    throw new ErrorCaf('la llave privada del CAF no corresponde a su llave pública');
  }

  return {
    rutEmisor: normalizarRut(da.RE),
    razonSocial: da.RS ?? '',
    tipo,
    desde,
    hasta,
    autorizadoEl: da.FA,
    llavePrivadaPem,
    llavePublicaPem,
    nodoCafXml: nodo.replace(/>\s+</g, '><').trim(),
  };
}
