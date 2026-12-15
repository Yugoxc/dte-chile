import { SignedXml } from 'xml-crypto';
import type { Certificado } from './certificado';

// XMLDSig como lo exige el SII: RSA-SHA1, digest SHA1 y C14N 1.0 (sí, SHA-1:
// es lo que valida el SII; no se puede subir de algoritmo por cuenta propia).
const C14N = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315';
const RSA_SHA1 = 'http://www.w3.org/2000/09/xmldsig#rsa-sha1';
const SHA1 = 'http://www.w3.org/2000/09/xmldsig#sha1';
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';

// El SII pide en KeyInfo tanto la llave pública (módulo y exponente) como el
// certificado X509; con solo uno de los dos rechaza la firma.
function keyInfo(cert: Certificado): string {
  return (
    `<KeyValue><RSAKeyValue><Modulus>${cert.modulo}</Modulus><Exponent>${cert.exponente}</Exponent></RSAKeyValue></KeyValue>` +
    `<X509Data><X509Certificate>${cert.certificadoBase64}</X509Certificate></X509Data>`
  );
}

function nuevoFirmador(cert: Certificado): SignedXml {
  return new SignedXml({
    privateKey: cert.llavePrivadaPem,
    signatureAlgorithm: RSA_SHA1,
    canonicalizationAlgorithm: C14N,
    getKeyInfoContent: () => keyInfo(cert),
  });
}

export interface OpcionesFirmaReferencia {
  /**
   * Transformación de la <Reference>: 'c14n' (por defecto) lleva la de C14N 1.0; 'enveloped' lleva UNA sola, la de
   * enveloped-signature, como los emisores que el SII acepta (@devlas/dte-sii). En ambos casos el digest es el SHA1 del
   * C14N 1.0 inclusivo del elemento (xml-crypto canonicaliza implícitamente tras un transform no canónico).
   */
  transformacion?: 'c14n' | 'enveloped';
}

/**
 * Firma el elemento con `ID=idReferencia` y deja la <Signature> como hermana
 * inmediatamente posterior (así la espera el esquema del DTE y del EnvioDTE).
 */
export function firmarReferencia(xml: string, idReferencia: string, cert: Certificado, opciones: OpcionesFirmaReferencia = {}): string {
  if (!/^[A-Za-z0-9_-]+$/.test(idReferencia)) throw new Error('ID de referencia inválido');
  const xpath = `//*[@ID='${idReferencia}']`;
  const f = nuevoFirmador(cert);
  f.addReference({ xpath, transforms: [opciones.transformacion === 'enveloped' ? ENVELOPED : C14N], digestAlgorithm: SHA1 });
  f.computeSignature(xml, { location: { reference: xpath, action: 'after' } });
  return formatearFirmaNueva(f.getSignedXml(), idReferencia);
}

// Base64 en líneas de 76 caracteres (válido en XMLDSig y como vienen los ejemplos del SII).
const envolver = (b64: string): string => (b64.replace(/\s+/g, '').match(/.{1,76}/g) ?? []).join('\n');

/**
 * El SII rechaza líneas de 4090+ caracteres, y la <Signature> trae el certificado en una sola. Se le ponen
 * saltos SOLO a la <Signature> recién creada (la que referencia `#id`; puede haber otras antes, las de cada
 * DTE dentro de un EnvioDTE) y solo fuera de <SignedInfo>: ese sí está firmado. SignatureValue y KeyInfo no
 * los cubre el digest de esta misma firma, y cuando después se firma el sobre ya llevan sus saltos puestos.
 */
function formatearFirmaNueva(xml: string, id: string): string {
  const ref = xml.indexOf(`<Reference URI="#${id}">`);
  const inicio = ref === -1 ? -1 : xml.lastIndexOf('<Signature ', ref);
  const finSigned = inicio === -1 ? -1 : xml.indexOf('</SignedInfo>', ref);
  const fin = finSigned === -1 ? -1 : xml.indexOf('</Signature>', finSigned);
  if (fin === -1) throw new Error('la firma generada no tiene la forma esperada');
  const cierre = fin + '</Signature>'.length;
  const abre = xml.indexOf('>', inicio) + 1; // fin de «<Signature xmlns="…">»
  const cabeza = xml.slice(inicio, abre) + '\n' + xml.slice(abre, finSigned + '</SignedInfo>'.length);
  const resto = xml
    .slice(finSigned + '</SignedInfo>'.length, cierre)
    .replace(/></g, '>\n<')
    .replace(/(<SignatureValue>)([^<]+)/, (_m, a: string, b: string) => a + envolver(b))
    .replace(/(<Modulus>)([^<]+)/, (_m, a: string, b: string) => a + envolver(b))
    .replace(/(<X509Certificate>)([^<]+)/, (_m, a: string, b: string) => a + envolver(b));
  const antes = xml.slice(0, inicio);
  const despues = xml.slice(cierre);
  return antes + (antes.endsWith('>') ? '\n' : '') + cabeza + '\n' + resto.replace(/^\n/, '') + (despues.startsWith('<') ? '\n' : '') + despues;
}

/** Firma el documento entero (URI=""), para la solicitud de token. */
export function firmarDocumentoCompleto(xml: string, cert: Certificado): string {
  const f = nuevoFirmador(cert);
  f.addReference({ xpath: '/*', transforms: [ENVELOPED, C14N], digestAlgorithm: SHA1, isEmptyUri: true });
  f.computeSignature(xml, { location: { reference: '/*', action: 'append' } });
  return f.getSignedXml();
}
