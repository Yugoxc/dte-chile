import { generateKeyPairSync } from 'node:crypto';
import forge from 'node-forge';

// Solo para pruebas: genera un .pfx autofirmado con el RUT en el lugar donde
// lo ponen las certificadoras chilenas. Nunca se usa un certificado real.

let parMemo: { privada: string; publica: string } | undefined;
function par() {
  // Generar RSA es lo más lento de las pruebas: se hace una vez por proceso.
  parMemo ??= (() => {
    const k = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    return { privada: k.privateKey, publica: k.publicKey };
  })();
  return parMemo;
}

function sanConRut(rut: string): string {
  const asn1 = forge.asn1;
  const otherName = asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, true, [
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer('1.3.6.1.4.1.8321.1').getBytes()),
    asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, true, [
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.UTF8, false, forge.util.encodeUtf8(rut)),
    ]),
  ]);
  return asn1.toDer(asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [otherName])).getBytes();
}

export function crearPfxDePrueba(opts: {
  rut: string;
  vence: Date;
  clave?: string;
  /** 'serial' (por defecto, como IDOK Firma Electrónica) o 'san': dónde viaja el RUT. */
  rutEn?: 'san' | 'serial';
  nombre?: string;
}): { pfx: Buffer; clave: string } {
  const clave = opts.clave ?? 'clave-de-prueba';
  const { privada, publica } = par();
  const llavePriv = forge.pki.privateKeyFromPem(privada);
  const llavePub = forge.pki.publicKeyFromPem(publica);
  const cert = forge.pki.createCertificate();
  cert.publicKey = llavePub;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(opts.vence.getTime() - 365 * 86_400_000);
  cert.validity.notAfter = opts.vence;
  const attrs: forge.pki.CertificateField[] = [
    { name: 'commonName', value: opts.nombre ?? 'PERSONA DE PRUEBA' },
    { name: 'countryName', value: 'CL' },
  ];
  if (opts.rutEn !== 'san') {
    // Sujeto como el de IDOK: CN, emailAddress, serialNumber (RUT), C=CL, L=RM.
    attrs.push({ name: 'emailAddress', value: 'persona@prueba.cl' }, { name: 'serialNumber', value: opts.rut }, { name: 'localityName', value: 'RM' });
  }
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  if (opts.rutEn === 'san') {
    cert.setExtensions([{ id: '2.5.29.17', critical: false, value: sanConRut(opts.rut) } as never]);
  }
  cert.sign(llavePriv, forge.md.sha256.create());
  // 3DES: es lo que forge sabe escribir y lo que traen los .pfx de las certificadoras chilenas.
  const p12 = forge.pkcs12.toPkcs12Asn1(llavePriv, [cert], clave, { algorithm: '3des' });
  const der = forge.asn1.toDer(p12).getBytes();
  return { pfx: Buffer.from(der, 'binary'), clave };
}
