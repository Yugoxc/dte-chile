import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import type { EmpresaEmisora } from '../../src/db';
import { generarPdf, generarMuestras, extraerTed, imagenTimbre } from '../../src/pdf/documento';
import { DECLARACION_LEY_19983 } from '../../src/recepcion/respuestas';
import { armarDte } from '../../src/sii/dte';
import { leerCaf } from '../../src/sii/caf';
import { leerPfx } from '../../src/sii/certificado';
import { crearCafDePrueba } from '../ayudas/caf-de-prueba';
import { crearPfxDePrueba } from '../ayudas/pfx-de-prueba';

const empresa: EmpresaEmisora = {
  rut: '76222222-1', razonSocial: 'Empresa de Prueba SpA', giro: 'Servicios de software', acteco: [620100], direccion: 'Av. Providencia 1234',
  comuna: 'Providencia', ciudad: 'Santiago', resolucionNumero: 80, resolucionFecha: new Date('2014-08-22T00:00:00Z'), ambiente: 'certificacion',
};

function dteDePrueba(tipo: 33 | 34 | 46 | 56 | 61 = 33) {
  const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2030-01-01') });
  const cert = leerPfx(pfx, clave);
  const caf = leerCaf(crearCafDePrueba({ rut: empresa.rut, tipo, desde: 1, hasta: 10 }));
  return armarDte(
    {
      tipo, fechaEmision: '2026-12-06',
      ...(tipo === 56 || tipo === 61 ? { referencias: [{ tipoDoc: 33 as const, folio: '1', fecha: '2026-12-06', razon: 'Anula factura', codigo: 1 as const }] } : {}),
      receptor: { rut: '76123456-0', razonSocial: 'Cliente Ñandú SpA', giro: 'Comercio', direccion: 'Calle 1', comuna: 'Ñuñoa' },
      items: [{ nombre: 'Servicio de desarrollo', cantidad: 2, precioUnitario: 50000, ...(tipo === 34 ? { exento: true } : {}) }],
    },
    empresa, 7, caf, cert, new Date('2026-12-06T12:00:00Z'),
  );
}

// pdfkit comprime los flujos (deflate) y parte cada texto en trozos hexadecimales con ajustes de
// espaciado ([<496e> 40 <766572>] TJ): se descomprime y se une cada arreglo en una línea de texto.
function lineasDelPdf(pdf: Buffer): string[] {
  const s = pdf.toString('latin1');
  const lineas: string[] = [];
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const fin = s.indexOf('endstream', m.index);
    let contenido: string;
    try {
      contenido = inflateSync(pdf.subarray(m.index + m[0].length, fin)).toString('latin1');
    } catch {
      continue; // imagen u otro flujo sin deflate
    }
    for (const t of contenido.matchAll(/\[([^\]]*)\]\s*TJ/g)) {
      lineas.push([...t[1].matchAll(/<([0-9a-f]*)>/gi)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join(''));
    }
  }
  return lineas;
}

test('el PDF de una factura trae folio, razón social, totales y las leyendas del timbre', async () => {
  const xml = dteDePrueba();
  const pdf = await generarPdf(xml, empresa);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  const lineas = lineasDelPdf(pdf);
  const hay = (frag: string) => assert.ok(lineas.some((l) => l.includes(frag)), `falta «${frag}» en: ${lineas.join(' | ')}`);
  for (const frag of ['Empresa de Prueba SpA', 'FACTURA ELECTR\u00d3NICA', 'N\u00b0 7', 'Cliente \u00d1and\u00fa SpA', 'Timbre Electr\u00f3nico SII', 'Res. 80 de 2014', 'Verifique documento: www.sii.cl', '$ 119.000', '76.222.222-1']) hay(frag);
});

test('el PDF417 se genera desde el TED exacto del XML y es una imagen PNG', async () => {
  const xml = dteDePrueba();
  const ted = extraerTed(xml);
  assert.match(ted, /^<TED version="1.0"><DD><RE>76222222-1<\/RE><TD>33<\/TD><F>7<\/F>/);
  assert.ok(ted.endsWith('</TED>'));
  const png = await imagenTimbre(ted);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // Otro TED, otra imagen: la imagen depende de los bytes del timbre.
  assert.notDeepEqual(png, await imagenTimbre(ted.replace('<F>7</F>', '<F>8</F>')));
});

test('un XML sin timbre falla con un mensaje claro', async () => {
  await assert.rejects(generarPdf('<DTE><Documento ID="x"></Documento></DTE>', empresa), /timbre|Documento|Encabezado|undefined/i);
});

test('funciona también con el EnvioDTE completo', async () => {
  const xml = dteDePrueba();
  const sobre = `<?xml version="1.0" encoding="ISO-8859-1"?><EnvioDTE><SetDTE ID="x">${xml}</SetDTE></EnvioDTE>`;
  const pdf = await generarPdf(sobre, empresa);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
});


const unir = (lineas: string[]) => lineas.join(' ').replace(/\s+/g, ' ');
const paginas = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g) ?? []).length;

test('la copia cedible de una factura trae CEDIBLE, el recuadro de acuse y la declaración de la Ley 19.983', async () => {
  const lineas = lineasDelPdf(await generarPdf(dteDePrueba(33), empresa, { cedible: true }));
  const todo = unir(lineas);
  for (const frag of ['CEDIBLE', 'Nombre', 'R.U.T.', 'Fecha', 'Recinto', 'Firma', 'Timbre Electr\u00f3nico SII']) {
    assert.ok(todo.includes(frag), `falta «${frag}» en: ${todo}`);
  }
  assert.ok(todo.includes(DECLARACION_LEY_19983), `falta la declaración en: ${todo}`);
});

test('la copia tributaria (sin opciones o con cedible: false) no trae nada de cedible', async () => {
  for (const opciones of [undefined, { cedible: false }]) {
    const todo = unir(lineasDelPdf(await generarPdf(dteDePrueba(33), empresa, opciones)));
    for (const frag of ['CEDIBLE', 'Recinto', 'acuse']) assert.ok(!todo.includes(frag), `sobra «${frag}»`);
    assert.ok(!todo.includes(DECLARACION_LEY_19983));
  }
});

test('cedible aplica a 33, 34 y 46 y se ignora en 56 y 61', async () => {
  for (const tipo of [33, 34, 46] as const) {
    const todo = unir(lineasDelPdf(await generarPdf(dteDePrueba(tipo), empresa, { cedible: true })));
    assert.ok(todo.includes('CEDIBLE') && todo.includes('Recinto'), `el ${tipo} debía traer la copia cedible`);
  }
  for (const tipo of [56, 61] as const) {
    const xml = dteDePrueba(tipo);
    const con = await generarPdf(xml, empresa, { cedible: true });
    const todo = unir(lineasDelPdf(con));
    for (const frag of ['CEDIBLE', 'Recinto']) assert.ok(!todo.includes(frag), `el ${tipo} no tiene cedible pero trae «${frag}»`);
    assert.ok(!todo.includes(DECLARACION_LEY_19983));
    assert.deepEqual(lineasDelPdf(con), lineasDelPdf(await generarPdf(xml, empresa)));
  }
});

test('generarMuestras junta en un PDF la copia tributaria y, si corresponde, la cedible: una 33 y una 61 son 3 páginas', async () => {
  const pdf = await generarMuestras([dteDePrueba(33), dteDePrueba(61)], empresa);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.equal(paginas(pdf), 3);
  const todo = unir(lineasDelPdf(pdf));
  // Una sola cedible (la de la 33), y las dos notas/facturas presentes.
  assert.equal(todo.split('CEDIBLE').length - 1, 1);
  assert.ok(todo.includes('FACTURA ELECTR\u00d3NICA') && todo.includes('NOTA DE CR\u00c9DITO ELECTR\u00d3NICA'));
});

test('generarMuestras: 34 y 46 también llevan cedible; 56 no; sin documentos falla', async () => {
  assert.equal(paginas(await generarMuestras([dteDePrueba(34), dteDePrueba(46), dteDePrueba(56)], empresa)), 5);
  await assert.rejects(generarMuestras([], empresa), /al menos un/i);
});

test('el PDF de una nota de crédito que solo corrige texto (total 0) se genera y muestra $ 0', async () => {
  const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2030-01-01') });
  const xml = armarDte(
    {
      tipo: 61, fechaEmision: '2026-12-06',
      referencias: [{ tipoDoc: 33, folio: '1', fecha: '2026-12-06', razon: 'CORRIGE GIRO DEL RECEPTOR', codigo: 2 }],
      receptor: { rut: '76123456-0', razonSocial: 'Cliente Ñandú SpA', giro: 'Comercio', direccion: 'Calle 1', comuna: 'Ñuñoa' },
      items: [{ nombre: 'CORRIGE GIRO DEL RECEPTOR', cantidad: 1, precioUnitario: 0 }],
    },
    empresa, 7, leerCaf(crearCafDePrueba({ rut: empresa.rut, tipo: 61, desde: 1, hasta: 10 })), leerPfx(pfx, clave), new Date('2026-12-06T12:00:00Z'),
    { permitirTotalCero: true },
  );
  const pdf = await generarPdf(xml, empresa);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  const todo = lineasDelPdf(pdf).join(' ');
  assert.ok(todo.includes('NOTA DE CR'), todo);
  assert.ok(todo.includes('$ 0'), todo);
});

test('el timbre va en PNG de grises sin alfa y el PDF no lleva /SMask (PDF más simple)', async () => {
  const png = await imagenTimbre(extraerTed(dteDePrueba()));
  assert.equal(png[25], 0, 'tipo de color 0 = escala de grises');
  assert.equal(png[24], 8);
  const pdf = await generarPdf(dteDePrueba(), empresa);
  assert.equal(pdf.includes(Buffer.from('/SMask')), false);
  // Los píxeles siguen siendo solo blanco y negro: el PDF417 no se degrada al quitar el alfa.
  const idat = png.subarray(png.indexOf('IDAT') + 4, png.indexOf('IEND') - 8);
  const ancho = png.readUInt32BE(16);
  const crudo = inflateSync(idat);
  const valores = new Set<number>();
  for (let i = 0; i < crudo.length; i++) if (i % (ancho + 1) !== 0) valores.add(crudo[i]);
  assert.deepEqual([...valores].sort((a, b) => a - b), [0, 255]);
});
