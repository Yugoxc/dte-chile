import forge from 'node-forge';
import { normalizarRut } from '../rut';

// OID con el que las entidades certificadoras chilenas (E-CertChile, Acepta,
// etc.) guardan el RUT del titular dentro de subjectAltName (otherName).
const OID_RUT_SAN = '1.3.6.1.4.1.8321.1';

export interface Certificado {
  llavePrivadaPem: string;
  certificadoPem: string;
  /** DER del certificado en base64: va en <X509Certificate> de la firma. */
  certificadoBase64: string;
  /** Módulo y exponente públicos en base64: van en <RSAKeyValue>. */
  modulo: string;
  exponente: string;
  rutTitular: string;
  nombreTitular: string;
  venceEl: Date;
}

export class ErrorCertificado extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorCertificado';
  }
}

function bigIntABase64(n: forge.jsbn.BigInteger): string {
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  return Buffer.from(hex, 'hex').toString('base64');
}

// Busca el RUT dentro de la extensión subjectAltName leyendo el DER a mano:
// forge no decodifica los otherName, que es justo donde viene el RUT.
function rutDesdeSan(cert: forge.pki.Certificate): string | undefined {
  const ext = cert.extensions.find((e: { id?: string }) => e.id === '2.5.29.17') as
    | { value?: string }
    | undefined;
  if (!ext?.value) return undefined;
  try {
    const raiz = forge.asn1.fromDer(ext.value);
    const nombres = raiz.value as forge.asn1.Asn1[];
    for (const gn of nombres) {
      // [0] constructed = otherName { OID, [0] EXPLICIT valor }
      if (gn.tagClass !== forge.asn1.Class.CONTEXT_SPECIFIC || gn.type !== 0) continue;
      const hijos = gn.value as forge.asn1.Asn1[];
      const oid = forge.asn1.derToOid(hijos[0].value as string);
      if (oid !== OID_RUT_SAN) continue;
      const explicito = hijos[1].value as forge.asn1.Asn1[];
      const texto = explicito[0].value as string;
      return texto;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function rutDesdeSujeto(cert: forge.pki.Certificate): string | undefined {
  const sn = cert.subject.getField({ name: 'serialNumber' }) as { value?: string } | null;
  return sn?.value;
}

export function leerPfx(pfx: Buffer, clave: string): Certificado {
  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(pfx.toString('binary')));
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, clave);
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    // Nunca se incluye la clave en el mensaje.
    if (/password|MAC/i.test(msg)) throw new ErrorCertificado('clave incorrecta');
    throw new ErrorCertificado('archivo .pfx ilegible');
  }

  const llaves = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] ?? [];
  const llavesPlano = p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] ?? [];
  const llave = [...llaves, ...llavesPlano][0]?.key as forge.pki.rsa.PrivateKey | undefined;
  if (!llave) throw new ErrorCertificado('el .pfx no trae llave privada');

  const certs = (p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? [])
    .map((b) => b.cert)
    .filter((c): c is forge.pki.Certificate => !!c);
  // El .pfx puede traer la cadena de la CA: se toma el certificado que corresponde a la llave.
  const cert = certs.find((c) => (c.publicKey as forge.pki.rsa.PublicKey).n.compareTo(llave.n) === 0);
  if (!cert) throw new ErrorCertificado('el .pfx no trae el certificado de la llave');

  // Orden: primero el serialNumber del sujeto (así lo emite IDOK Firma Electrónica, el
  // certificador: CN, emailAddress, serialNumber=<RUT>, C=CL, L=RM); si no está, el
  // otherName de subjectAltName con el OID de las demás certificadoras chilenas.
  const rutCrudo = rutDesdeSujeto(cert) ?? rutDesdeSan(cert);
  if (!rutCrudo) throw new ErrorCertificado('no se encontró el RUT del titular en el certificado');
  let rutTitular: string;
  try {
    rutTitular = normalizarRut(rutCrudo);
  } catch {
    throw new ErrorCertificado('el RUT del certificado tiene un formato inesperado');
  }

  const pub = cert.publicKey as forge.pki.rsa.PublicKey;
  return {
    llavePrivadaPem: forge.pki.privateKeyToPem(llave),
    certificadoPem: forge.pki.certificateToPem(cert),
    certificadoBase64: forge.util.encode64(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes()),
    modulo: bigIntABase64(pub.n),
    exponente: bigIntABase64(pub.e),
    rutTitular,
    nombreTitular: (cert.subject.getField('CN') as { value?: string } | null)?.value ?? '',
    venceEl: cert.validity.notAfter,
  };
}

export function diasParaVencer(c: Pick<Certificado, 'venceEl'>, hoy: Date): number {
  return Math.floor((c.venceEl.getTime() - hoy.getTime()) / 86_400_000);
}
