// Prueba real: autenticarse en el ambiente de CERTIFICACIÓN del
// SII con tu certificado. Imprime solo la cantidad de caracteres del
// token, nunca el token. Si falla, el error exacto del SII se imprime tal cual.
// Uso: pnpm tsx scripts/probar-token.ts <ruta.pfx>
import { readFileSync } from 'node:fs';
import { obtenerToken } from '../src/sii/autenticacion';
import { ErrorSii } from '../src/sii/errores';
import { leerPfx } from '../src/sii/certificado';
import { pedirClave } from './ayudas/clave';

const ruta = process.argv[2];
if (!ruta) {
  console.error('Uso: pnpm tsx scripts/probar-token.ts <ruta.pfx>');
  process.exit(1);
}

const clave = await pedirClave('Clave del certificado (no se muestra): ');
try {
  const cert = leerPfx(readFileSync(ruta), clave);
  console.log(`certificado de ${cert.rutTitular} (${cert.nombreTitular})`);
  const token = await obtenerToken('certificacion', cert);
  console.log(`token obtenido (${token.length} caracteres)`);
} catch (e) {
  if (e instanceof ErrorSii) console.error(`El SII respondió: código ${e.codigo} · ${e.message} · reintentable=${e.reintentable}`);
  else console.error(e instanceof Error ? e.message : 'error desconocido');
  process.exit(1);
}
