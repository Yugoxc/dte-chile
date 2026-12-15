import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVerify } from 'node:crypto';
import { armarDte, type EntradaDocumento } from '../../src/sii/dte';
import { generarTed } from '../../src/sii/ted';
import { validarContraXsd } from '../../src/sii/validar-xsd';
import { leerCaf } from '../../src/sii/caf';
import { leerPfx } from '../../src/sii/certificado';
import { aIso88591 } from '../../src/sii/codificacion';
import { ErrorEntrada } from '../../src/emision/errores';
import { crearCafDePrueba } from '../ayudas/caf-de-prueba';
import { crearPfxDePrueba } from '../ayudas/pfx-de-prueba';
import type { EmpresaEmisora } from '../../src/db';

const RUT = '76222222-1';
const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2030-01-01') });
const cert = leerPfx(pfx, clave);
const empresa: EmpresaEmisora = {
  rut: RUT, razonSocial: 'Empresa de Prueba SpA', giro: 'Servicios de software', acteco: [620100], direccion: 'Av. Providencia 1234',
  comuna: 'Providencia', ciudad: 'Santiago', resolucionNumero: 0, resolucionFecha: new Date('2026-12-01'), ambiente: 'certificacion',
};
const ahora = new Date('2026-12-06T15:30:00Z');
const cafDe = (tipo: number) => leerCaf(crearCafDePrueba({ rut: RUT, tipo, desde: 1, hasta: 100, razonSocial: 'Empresa de Prueba SpA' }));

const base: EntradaDocumento = {
  tipo: 33,
  fechaEmision: '2026-12-06',
  receptor: { rut: '76123456-0', razonSocial: 'Comercial Peñalolén Ñuñoa Ltda', giro: 'Comercio', direccion: 'Los Aromos 100', comuna: 'Peñalolén', ciudad: 'Santiago', correoContacto: 'pagos@cliente.cl' },
  items: [{ nombre: 'Servicio de desarrollo', descripcion: 'Mes de diciembre', cantidad: 1, precioUnitario: 100000 }],
};
const ref33 = { tipoDoc: 33 as const, folio: '1', fecha: '2026-12-06', razon: 'Anula factura' };
const entradas: Record<number, EntradaDocumento> = {
  33: base,
  34: { ...base, tipo: 34, items: [{ nombre: 'Servicio exento', cantidad: 1, precioUnitario: 50000, exento: true }] },
  46: { ...base, tipo: 46 },
  56: { ...base, tipo: 56, referencias: [{ ...ref33, codigo: 3 }] },
  61: { ...base, tipo: 61, referencias: [{ ...ref33, codigo: 1 }] },
};

test('el DTE se firma con la raíz completa (xmlns y xmlns:xsi, ninguno se quita) y su Reference lleva solo enveloped-signature (DTE-3-505)', () => {
  for (const tipo of [33, 34, 46, 56, 61]) {
    const xml = armarDte(entradas[tipo], empresa, 7, cafDe(tipo), cert, ahora);
    assert.ok(xml.startsWith('<DTE xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="1.0">\n<Documento ID="T'), `tipo ${tipo}`);
    const ref = /<Reference URI="#T[^"]+">[\s\S]*?<\/Reference>/.exec(xml)![0];
    assert.deepEqual([...ref.matchAll(/<Transform Algorithm="([^"]+)"/g)].map((m) => m[1]), ['http://www.w3.org/2000/09/xmldsig#enveloped-signature'], `tipo ${tipo}`);
  }
});

for (const tipo of [33, 34, 46, 56, 61]) {
  test(`el DTE ${tipo} firmado pasa el XSD del SII`, () => {
    const xml = armarDte(entradas[tipo], empresa, 7, cafDe(tipo), cert, ahora);
    const r = validarContraXsd(xml, 'DTE');
    assert.deepEqual(r.errores, []);
    assert.equal(r.ok, true);
    assert.match(xml, new RegExp(`<Documento ID="T${tipo}F7">`));
  });
}

test('el ID del documento es T<tipo>F<folio>', () => {
  assert.match(armarDte(base, empresa, 42, cafDe(33), cert, ahora), /<Documento ID="T33F42">/);
});

test('56 y 61 sin referencias o sin código de referencia son error antes de armar', () => {
  assert.throws(() => armarDte({ ...base, tipo: 56 }, empresa, 1, cafDe(56), cert, ahora), (e: unknown) => e instanceof ErrorEntrada && e.campo === 'referencias');
  assert.throws(() => armarDte({ ...base, tipo: 61, referencias: [] }, empresa, 1, cafDe(61), cert, ahora), ErrorEntrada);
  assert.throws(() => armarDte({ ...base, tipo: 61, referencias: [ref33] }, empresa, 1, cafDe(61), cert, ahora), /código/);
});

test('un CAF de otro tipo o un folio fuera de rango se rechazan', () => {
  assert.throws(() => armarDte(base, empresa, 1, cafDe(34), cert, ahora), /CAF/);
  assert.throws(() => armarDte(base, empresa, 101, cafDe(33), cert, ahora), /fuera del rango/);
});

test('TED: FRMT verifica con la llave pública del CAF sobre el DD aplanado; IT1 y RSR a 40', () => {
  const caf = cafDe(33);
  const largo = 'x'.repeat(60);
  const ted = generarTed(
    { rutEmisor: RUT, tipo: 33, folio: 5, fechaEmision: '2026-12-06', rutReceptor: '76123456-0', razonSocialReceptor: largo, montoTotal: 119000, primerItem: 'Ítem ' + largo, timbradoEl: ahora },
    caf,
  );
  const dd = /<DD>[\s\S]*<\/DD>/.exec(ted)![0];
  const frmt = /<FRMT algoritmo="SHA1withRSA">([^<]+)<\/FRMT>/.exec(ted)![1];
  assert.equal(createVerify('sha1').update(aIso88591(dd)).verify(caf.llavePublicaPem, frmt, 'base64'), true);
  assert.ok(!/>\s+</.test(dd), 'sin espacios entre etiquetas');
  assert.match(dd, new RegExp(`<RSR>x{40}</RSR>`));
  assert.equal(/<IT1>([^<]*)<\/IT1>/.exec(dd)![1].length, 40);
  assert.ok(dd.includes(caf.nodoCafXml));
  assert.ok(!ted.includes('PRIVATE KEY'));
});

test('el TED del DTE armado lleva el monto total y la glosa del primer ítem', () => {
  const xml = armarDte(base, empresa, 3, cafDe(33), cert, ahora);
  assert.match(xml, /<MNT>119000<\/MNT><IT1>Servicio de desarrollo<\/IT1>/);
  assert.match(xml, /<TSTED>2026-12-06T12:30:00<\/TSTED>/); // 15:30Z = 12:30 en Chile (UTC-3, verano)
});

test('la razón social con tildes y ñ sale intacta en bytes ISO-8859-1', () => {
  const xml = armarDte(base, empresa, 1, cafDe(33), cert, ahora);
  const bytes = aIso88591(xml);
  const buscada = aIso88591('<RznSocRecep>Comercial Peñalolén Ñuñoa Ltda</RznSocRecep>');
  assert.ok(bytes.includes(buscada));
  assert.ok(bytes.includes(Buffer.from([0xf1]))); // ñ = 0xF1
});

test('un emoji o comilla tipográfica en la glosa es error y no se emite', () => {
  const malo = { ...base, items: [{ nombre: 'Servicio 😀', cantidad: 1, precioUnitario: 1000 }] };
  assert.throws(() => armarDte(malo, empresa, 1, cafDe(33), cert, ahora), (e: unknown) => e instanceof ErrorEntrada && /carácter no permitido/.test(e.message));
  const comillas = { ...base, receptor: { ...base.receptor, razonSocial: 'Empresa “X”' } };
  assert.throws(() => armarDte(comillas, empresa, 1, cafDe(33), cert, ahora), /carácter no permitido/);
});

test('un texto más largo de lo que admite el XSD es error claro', () => {
  const largo = { ...base, items: [{ nombre: 'a'.repeat(81), cantidad: 1, precioUnitario: 1000 }] };
  assert.throws(() => armarDte(largo, empresa, 1, cafDe(33), cert, ahora), /80 caracteres/);
});

test('caracteres especiales XML (&, <) se escapan y el documento sigue validando', () => {
  const e = { ...base, receptor: { ...base.receptor, razonSocial: 'Pérez & Hijos <Ltda>' } };
  const xml = armarDte(e, empresa, 1, cafDe(33), cert, ahora);
  assert.match(xml, /Pérez &amp; Hijos &lt;Ltda&gt;/);
  assert.deepEqual(validarContraXsd(xml, 'DTE').errores, []);
});

test('46: ImptoReten con código 15 y total igual al neto; las líneas afectas llevan CodImpAdic 15', () => {
  const xml = armarDte(entradas[46], empresa, 1, cafDe(46), cert, ahora);
  assert.match(xml, /<ImptoReten><TipoImp>15<\/TipoImp><TasaImp>19<\/TasaImp><MontoImp>19000<\/MontoImp><\/ImptoReten><MntTotal>100000<\/MntTotal>/);
  assert.match(xml, /<CodImpAdic>15<\/CodImpAdic><MontoItem>/);
});

test('un DTE inválido contra el XSD se detecta (RUT mal formado)', () => {
  const xml = armarDte(base, empresa, 1, cafDe(33), cert, ahora).replace('<RUTRecep>76123456-0', '<RUTRecep>basura');
  const r = validarContraXsd(xml, 'DTE');
  assert.equal(r.ok, false);
  assert.ok(r.errores.some((l) => /RUTRecep/.test(l)));
});

// ── Certificación: referencia al set de pruebas y nota que solo corrige texto ──
const refSet = { tipoDoc: 'SET' as const, folio: '0', fecha: '2026-12-06', razon: 'CASO 4223190-3' };

test('una nota con la referencia SET (sin código) y la del documento corregido pasa el XSD', () => {
  const entrada: EntradaDocumento = { ...base, tipo: 61, referencias: [refSet, { ...ref33, codigo: 3 }] };
  const xml = armarDte(entrada, empresa, 1, cafDe(61), cert, ahora);
  assert.deepEqual(validarContraXsd(xml, 'DTE').errores, []);
  assert.match(xml, /<TpoDocRef>SET<\/TpoDocRef><FolioRef>0<\/FolioRef><FchRef>2026-12-06<\/FchRef><RazonRef>CASO 4223190-3<\/RazonRef>/);
});

test('una nota solo con la referencia SET sigue siendo error: debe referenciar un documento real con código', () => {
  assert.throws(() => armarDte({ ...base, tipo: 61, referencias: [refSet] }, empresa, 1, cafDe(61), cert, ahora), (e: unknown) => e instanceof ErrorEntrada && e.campo === 'referencias');
});

test('nota que corrige texto (código 2) con total cero: solo si se pide expresamente, y pasa el XSD', () => {
  const entrada: EntradaDocumento = {
    ...base, tipo: 61,
    items: [{ nombre: 'CORRIGE GIRO DEL RECEPTOR', cantidad: 1, precioUnitario: 0 }],
    referencias: [refSet, { ...ref33, codigo: 2, razon: 'CORRIGE GIRO DEL RECEPTOR' }],
  };
  assert.throws(() => armarDte(entrada, empresa, 1, cafDe(61), cert, ahora), (e: unknown) => e instanceof ErrorEntrada && /mayor que cero/.test(e.message));
  const xml = armarDte(entrada, empresa, 1, cafDe(61), cert, ahora, { permitirTotalCero: true });
  const r = validarContraXsd(xml, 'DTE');
  assert.deepEqual(r.errores, []);
  assert.match(xml, /<MntTotal>0<\/MntTotal>/);
  assert.doesNotMatch(xml, /<MntNeto>/);
  // La línea sin precio va solo con la glosa y MontoItem 0: con QtyItem el SII responde «Los Valores de la Linea 1
  // del Detalle No Cuadran» (sets de prueba rechazados por el SII). Tampoco lleva IndExe aunque la nota sea exenta.
  assert.match(xml, /<Detalle>\s*<NroLinDet>1<\/NroLinDet>\s*<NmbItem>CORRIGE GIRO DEL RECEPTOR<\/NmbItem>\s*<MontoItem>0<\/MontoItem>\s*<\/Detalle>/);
  const exenta = armarDte({ ...entrada, items: [{ ...entrada.items[0], exento: true }] }, empresa, 2, cafDe(61), cert, ahora, { permitirTotalCero: true });
  assert.doesNotMatch(exenta, /<IndExe>|<QtyItem>/);
  assert.deepEqual(validarContraXsd(exenta, 'DTE').errores, []);
  // La excepción es estrecha: con un código distinto de 2 el total cero sigue prohibido.
  const corrigeMontos: EntradaDocumento = { ...entrada, referencias: [refSet, { ...ref33, codigo: 3 }] };
  assert.throws(() => armarDte(corrigeMontos, empresa, 1, cafDe(61), cert, ahora, { permitirTotalCero: true }), ErrorEntrada);
  // Y una factura nunca.
  assert.throws(() => armarDte({ ...base, items: [{ nombre: 'x', cantidad: 1, precioUnitario: 0 }] }, empresa, 1, cafDe(33), cert, ahora, { permitirTotalCero: true }), ErrorEntrada);
});

test('UnmdItem va entre QtyItem y PrcItem, valida contra el XSD y no pasa de 4 caracteres', () => {
  const conUnidad: EntradaDocumento = { ...base, tipo: 34, items: [{ nombre: 'Horas programador', cantidad: 5, precioUnitario: 3859, unidad: 'Hora', exento: true }] };
  const xml = armarDte(conUnidad, empresa, 7, cafDe(34), cert, ahora);
  assert.match(xml, /<QtyItem>5<\/QtyItem><UnmdItem>Hora<\/UnmdItem><PrcItem>3859<\/PrcItem>/);
  assert.deepEqual(validarContraXsd(xml, 'DTE').errores, []);
  assert.doesNotMatch(armarDte(entradas[34], empresa, 8, cafDe(34), cert, ahora), /UnmdItem/);
  const larga: EntradaDocumento = { ...conUnidad, items: [{ ...conUnidad.items[0], unidad: 'Horas' }] };
  assert.throws(() => armarDte(larga, empresa, 9, cafDe(34), cert, ahora), (e: unknown) => e instanceof ErrorEntrada && e.campo === 'items[0].unidad' && /4 caracteres/.test(e.message));
});

test('nota de crédito de una factura de compra (46): retención código 15 en las líneas y en los totales', () => {
  const ref46 = { tipoDoc: 46 as const, folio: '2', fecha: '2026-12-06', codigo: 3 as const, razon: 'DEVOLUCION DE MERCADERIA ITEMS 1 Y 2' };
  const nc: EntradaDocumento = { ...base, tipo: 61, items: [{ nombre: 'Producto 1', cantidad: 352, precioUnitario: 8028 }], referencias: [refSet, ref46] };
  const xml = armarDte(nc, empresa, 3, cafDe(61), cert, ahora);
  assert.match(xml, /<CodImpAdic>15<\/CodImpAdic>/);
  assert.match(xml, /<ImptoReten>\s*<TipoImp>15<\/TipoImp>\s*<TasaImp>19<\/TasaImp>\s*<MontoImp>536913<\/MontoImp>\s*<\/ImptoReten>/);
  assert.match(xml, /<MntTotal>2825856<\/MntTotal>/);
  assert.deepEqual(validarContraXsd(xml, 'DTE').errores, []);
  // La 56 que anula esa nota referencia a la 61, no a la 46: retiene solo si viene marcada.
  const nd: EntradaDocumento = { ...nc, tipo: 56, referencias: [refSet, { tipoDoc: 61, folio: '3', fecha: '2026-12-06', codigo: 1, razon: 'ANULA NOTA DE CREDITO ELECTRONICA' }] };
  assert.doesNotMatch(armarDte(nd, empresa, 4, cafDe(56), cert, ahora), /ImptoReten/);
  assert.match(armarDte({ ...nd, retencionIvaTotal: true }, empresa, 5, cafDe(56), cert, ahora), /<MntTotal>2825856<\/MntTotal>/);
});
