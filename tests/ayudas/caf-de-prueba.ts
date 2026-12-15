import { generateKeyPairSync } from 'node:crypto';

// Solo para pruebas: un CAF con la estructura del SII, par RSA propio (512 bits
// como los reales) y una firma de autorización FALSA (nadie valida la del SII acá).
export function crearCafDePrueba(opts: {
  rut: string;
  tipo: number;
  desde: number;
  hasta: number;
  razonSocial?: string;
  fecha?: string;
}): string {
  const k = generateKeyPairSync('rsa', { modulusLength: 512 });
  const jwk = k.publicKey.export({ format: 'jwk' });
  const m = Buffer.from(jwk.n as string, 'base64url').toString('base64');
  const e = Buffer.from(jwk.e as string, 'base64url').toString('base64');
  const pemPriv = k.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const pemPub = k.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return `<?xml version="1.0"?>
<AUTORIZACION>
<CAF version="1.0">
<DA>
<RE>${opts.rut}</RE>
<RS>${opts.razonSocial ?? 'EMPRESA DE PRUEBA'}</RS>
<TD>${opts.tipo}</TD>
<RNG><D>${opts.desde}</D><H>${opts.hasta}</H></RNG>
<FA>${opts.fecha ?? '2026-12-01'}</FA>
<RSAPK><M>${m}</M><E>${e}</E></RSAPK>
<IDK>100</IDK>
</DA>
<FRMA algoritmo="SHA1withRSA">${Buffer.from('firma-falsa-del-sii').toString('base64')}</FRMA>
</CAF>
<RSASK>${pemPriv}</RSASK>
<RSAPUBK>${pemPub}</RSAPUBK>
</AUTORIZACION>
`;
}
