// Primer paso del diseño: revisar si el certificado de la empresa está vigente o hay
// que renovarlo. Imprime titular, RUT y vencimiento; nada más (jamás la clave
// ni el contenido del certificado).
// Uso: pnpm tsx scripts/revisar-certificado.ts <ruta.pfx>
import { readFileSync } from 'node:fs';
import { diasParaVencer, leerPfx } from '../src/sii/certificado';
import { pedirClave } from './ayudas/clave';

const ruta = process.argv[2];
if (!ruta) {
  console.error('Uso: pnpm tsx scripts/revisar-certificado.ts <ruta.pfx>');
  process.exit(1);
}

const clave = await pedirClave('Clave del certificado (no se muestra): ');
try {
  const c = leerPfx(readFileSync(ruta), clave);
  const dias = diasParaVencer(c, new Date());
  console.log(`Titular:     ${c.nombreTitular}`);
  console.log(`RUT:         ${c.rutTitular}`);
  console.log(`Vence el:    ${c.venceEl.toISOString().slice(0, 10)} (${dias} días)`);
  if (dias < 0) console.log('ATENCIÓN: el certificado está VENCIDO.');
  else if (dias <= 30) console.log('ATENCIÓN: vence en 30 días o menos; conviene renovarlo ya.');
} catch (e) {
  console.error(e instanceof Error ? e.message : 'error al leer el certificado');
  process.exit(1);
}
