import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodificarSet, leerSet } from '../../src/certificacion/set';
import { emitirLote, entradasDeSet } from '../../src/certificacion/emitir-lote';
import { ErrorLibro, armarLibro, detalleDeVenta, periodoDeDetalles, leerComprasJson, libroDeVenta, type DetalleLibro, type OpcionesLibro } from '../../src/certificacion/libros';
import { leerEnvioDte } from '../../src/recepcion/leer-envio';
import { aIso88591 } from '../../src/sii/codificacion';
import { cargarCaf } from '../../src/emision/folios';
import { validarContraXsd } from '../../src/sii/validar-xsd';
import { verificarFirmaXml } from '../../src/sii/verificar-firma';
import { crearCafDePrueba } from '../ayudas/caf-de-prueba';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { AHORA, certProveedor, dteAjeno, envioAjeno } from '../ayudas/envio-de-prueba';
import { RUT, crearEscenario, type EscenarioWorker } from '../ayudas/escenario';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
after(() => prisma.$disconnect());

const opciones: OpcionesLibro = {
  empresa: { rut: '76222222-1', resolucionNumero: 0, resolucionFecha: '2026-12-01' },
  folioNotificacion: 4223190,
  ahora: AHORA,
};

const ventas: DetalleLibro[] = [
  { tipoDoc: 33, nroDoc: 1, tasaImp: 19, fchDoc: '2026-12-06', rutDoc: '76123456-0', rznSoc: 'Cliente Ñandú SpA', mntNeto: 100000, mntIva: 19000, mntTotal: 119000 },
  { tipoDoc: 33, nroDoc: 2, tasaImp: 19, fchDoc: '2026-12-06', rutDoc: '76123456-0', rznSoc: 'Cliente Ñandú SpA', mntExe: 5000, mntNeto: 200000, mntIva: 38000, mntTotal: 243000 },
  { tipoDoc: 34, nroDoc: 3, fchDoc: '2026-12-06', rutDoc: '76123456-0', rznSoc: 'Cliente Ñandú SpA', mntExe: 50000, mntTotal: 50000 },
  { tipoDoc: 61, nroDoc: 1, tasaImp: 19, fchDoc: '2026-12-06', rutDoc: '76123456-0', rznSoc: 'Cliente Ñandú SpA', tpoDocRef: 33, folioDocRef: 1, mntNeto: 10000, mntIva: 1900, mntTotal: 11900 },
  { tipoDoc: 33, nroDoc: 4, anulado: true },
];

const campo = (xml: string, nombre: string): string[] => [...xml.matchAll(new RegExp(`<${nombre}>([^<]*)</${nombre}>`, 'g'))].map((m) => m[1]);
const bloque = (xml: string, tpo: number) => new RegExp(`<TotalesPeriodo><TpoDoc>${tpo}</TpoDoc>[\\s\\S]*?</TotalesPeriodo>`).exec(xml)![0];

test('libro de ventas: valida contra LibroCV_v10.xsd, su firma verifica y la carátula trae lo que exige la certificación', () => {
  const xml = armarLibro('VENTA', '2026-12', ventas, certProveedor, opciones);
  const v = validarContraXsd(xml, 'LibroCompraVenta');
  assert.equal(v.ok, true, v.errores.join('|'));
  assert.equal(verificarFirmaXml(xml, 'LibroVentas'), true);
  // La Reference del libro lleva solo el transform enveloped-signature (como los emisores que el SII acepta; DTE-3-505).
  assert.deepEqual([...xml.matchAll(/<Transform Algorithm="([^"]+)"/g)].map((m) => m[1]), ['http://www.w3.org/2000/09/xmldsig#enveloped-signature']);
  assert.equal(campo(xml, 'TipoOperacion')[0], 'VENTA');
  assert.equal(campo(xml, 'TipoLibro')[0], 'ESPECIAL');
  assert.equal(campo(xml, 'TipoEnvio')[0], 'TOTAL');
  assert.equal(campo(xml, 'FolioNotificacion')[0], '4223190');
  assert.equal(campo(xml, 'PeriodoTributario')[0], '2026-12');
  assert.equal(campo(xml, 'RutEmisorLibro')[0], '76222222-1');
  assert.equal(campo(xml, 'RutEnvia')[0], certProveedor.rutTitular);
  assert.equal(campo(xml, 'NroResol')[0], '0');
  assert.equal(campo(xml, 'FchResol')[0], '2026-12-01');
  assert.ok(xml.includes('Cliente Ñandú SpA'));
});

test('notas de total 0 (NC de corrección de texto y la ND que la anula) llevan MntExe 0 explícito (LBR-3); los demás detalles no cambian', () => {
  const base = { fchDoc: '2026-12-06', rutDoc: '76123456-0', rznSoc: 'Cliente Ñandú SpA', mntTotal: 0 };
  const docs: DetalleLibro[] = [
    ventas[0],
    { ...base, tipoDoc: 61, nroDoc: 17, tpoDocRef: 33, folioDocRef: 1 },
    { ...base, tipoDoc: 56, nroDoc: 8, tpoDocRef: 61, folioDocRef: 17, mntNeto: 0, mntIva: 0 },
  ];
  const xml = armarLibro('VENTA', '2026-12', docs, certProveedor, opciones);
  const v = validarContraXsd(xml, 'LibroCompraVenta');
  assert.equal(v.ok, true, v.errores.join('|'));
  assert.equal(verificarFirmaXml(xml, 'LibroVentas'), true);
  const detalle = (tpo: number, folio: number) => new RegExp(`<Detalle><TpoDoc>${tpo}</TpoDoc><NroDoc>${folio}</NroDoc>[\\s\\S]*?</Detalle>`).exec(xml)![0];
  assert.match(detalle(61, 17), /<MntExe>0<\/MntExe>/);
  assert.match(detalle(56, 8), /<MntExe>0<\/MntExe><MntNeto>0<\/MntNeto><MntIVA>0<\/MntIVA>/);
  assert.ok(!detalle(33, 1).includes('MntExe'));
  // Los totales no cambian: MntExe 0 suma 0 y no cuenta como operación exenta.
  assert.deepEqual([campo(bloque(xml, 61), 'TotOpExe')[0], campo(bloque(xml, 61), 'TotMntExe')[0], campo(bloque(xml, 61), 'TotMntTotal')[0]], [undefined, '0', '0']);
  assert.deepEqual([campo(bloque(xml, 56), 'TotOpExe')[0], campo(bloque(xml, 56), 'TotMntExe')[0]], [undefined, '0']);
});

test('los totales del período salen de los detalles, por tipo de documento (los anulados cuentan como documento pero no suman montos)', () => {
  const xml = armarLibro('VENTA', '2026-12', ventas, certProveedor, opciones);
  const t33 = bloque(xml, 33);
  assert.equal(campo(t33, 'TotDoc')[0], '3');
  assert.equal(campo(t33, 'TotAnulado')[0], '1');
  assert.equal(campo(t33, 'TotOpExe')[0], '1');
  assert.equal(campo(t33, 'TotMntExe')[0], '5000');
  assert.equal(campo(t33, 'TotMntNeto')[0], '300000');
  assert.equal(campo(t33, 'TotMntIVA')[0], '57000');
  assert.equal(campo(t33, 'TotMntTotal')[0], '362000');
  const t34 = bloque(xml, 34);
  assert.deepEqual([campo(t34, 'TotDoc')[0], campo(t34, 'TotMntExe')[0], campo(t34, 'TotMntNeto')[0], campo(t34, 'TotMntIVA')[0], campo(t34, 'TotMntTotal')[0]], ['1', '50000', '0', '0', '50000']);
  assert.equal(campo(bloque(xml, 61), 'TotMntTotal')[0], '11900');
  // Un libro de ventas no lleva la columna de IVA recuperable de compras.
  assert.ok(!xml.includes('TotOpIVARec'));
  // El detalle de la nota lleva su referencia y el anulado solo su identificación.
  assert.match(xml, /<TpoDocRef>33<\/TpoDocRef><FolioDocRef>1<\/FolioDocRef>/);
  assert.match(xml, /<Detalle><TpoDoc>33<\/TpoDoc><NroDoc>4<\/NroDoc><Anulado>A<\/Anulado><\/Detalle>/);
});

test('si se altera algo del libro firmado, la firma ya no verifica', () => {
  const xml = armarLibro('VENTA', '2026-12', ventas, certProveedor, opciones);
  assert.equal(verificarFirmaXml(xml.replace('<TotMntTotal>50000</TotMntTotal>', '<TotMntTotal>50001</TotMntTotal>'), 'LibroVentas'), false);
});

const compras: DetalleLibro[] = [
  { tipoDoc: 30, nroDoc: 234, tasaImp: 19, fchDoc: '2026-12-01', rutDoc: '76555444-3', rznSoc: 'Proveedor Ltda', mntNeto: 10000, mntIva: 1900, mntTotal: 11900 },
  { tipoDoc: 33, nroDoc: 32, tasaImp: 19, fchDoc: '2026-12-02', rutDoc: '76555444-3', rznSoc: 'Proveedor Ltda', mntNeto: 20000, ivaUsoComun: 3800, mntTotal: 23800 },
  { tipoDoc: 33, nroDoc: 781, tasaImp: 19, fchDoc: '2026-12-03', rutDoc: '76555444-3', rznSoc: 'Proveedor Ltda', mntNeto: 10000, ivaNoRec: [{ codigo: 4, monto: 1900 }], mntTotal: 11900 },
  { tipoDoc: 34, nroDoc: 9, fchDoc: '2026-12-03', rutDoc: '76555444-3', rznSoc: 'Proveedor Ltda', mntExe: 8000, mntTotal: 8000 },
  { tipoDoc: 46, nroDoc: 8, tasaImp: 19, fchDoc: '2026-12-04', rutDoc: '76555444-3', rznSoc: 'Proveedor Ltda', mntNeto: 50000, mntIva: 9500, ivaRetTotal: 9500, mntTotal: 50000 },
  { tipoDoc: 33, nroDoc: 55, tasaImp: 19, fchDoc: '2026-12-04', rutDoc: '76555444-3', rznSoc: 'Proveedor Ltda', mntActivoFijo: 40000, mntIvaActivoFijo: 7600, mntTotal: 47600 },
  { tipoDoc: 33, nroDoc: 77, tasaImp: 19, fchDoc: '2026-12-05', rutDoc: '76555444-3', rznSoc: 'Proveedor Ltda', mntNeto: 10000, mntIva: 1900, otrosImp: [{ codigo: 15, tasa: 19, monto: 100 }], mntTotal: 12000 },
  { tipoDoc: 61, nroDoc: 451, tasaImp: 19, fchDoc: '2026-12-05', rutDoc: '76555444-3', rznSoc: 'Proveedor Ltda', tpoDocRef: 30, folioDocRef: 234, mntNeto: 1000, mntIva: 190, mntTotal: 1190 },
];

test('libro de compras con IVA de uso común, no recuperable, retención total, activo fijo y otros impuestos valida y firma', () => {
  const xml = armarLibro('COMPRA', '2026-12', compras, certProveedor, { ...opciones, factorProporcionalidad: 0.6 });
  const v = validarContraXsd(xml, 'LibroCompraVenta');
  assert.equal(v.ok, true, v.errores.join('|'));
  assert.equal(verificarFirmaXml(xml, 'LibroCompras'), true);
  assert.equal(campo(xml, 'TipoOperacion')[0], 'COMPRA');
  const t33 = bloque(xml, 33);
  assert.equal(campo(t33, 'TotDoc')[0], '4');
  assert.equal(campo(t33, 'TotOpIVAUsoComun')[0], '1');
  assert.equal(campo(t33, 'TotIVAUsoComun')[0], '3800');
  assert.equal(campo(t33, 'FctProp')[0], '0.600');
  assert.equal(campo(t33, 'TotCredIVAUsoComun')[0], '2280');
  assert.equal(campo(t33, 'CodIVANoRec')[0], '4');
  assert.equal(campo(t33, 'TotMntIVANoRec')[0], '1900');
  assert.equal(campo(t33, 'TotOpActivoFijo')[0], '1');
  assert.equal(campo(t33, 'TotMntActivoFijo')[0], '40000');
  assert.equal(campo(t33, 'TotMntIVAActivoFijo')[0], '7600');
  assert.equal(campo(t33, 'CodImp')[0], '15');
  assert.equal(campo(t33, 'TotMntImp')[0], '100');
  assert.equal(campo(t33, 'TotOpIVARec')[0], '1', 'solo el documento con IVA recuperable (MntIVA)');
  const t46 = bloque(xml, 46);
  assert.equal(campo(t46, 'TotOpIVARetTotal')[0], '1');
  assert.equal(campo(t46, 'TotIVARetTotal')[0], '9500');
});

test('sin documentos, con un folio repetido, con un período mal escrito o ESPECIAL sin FolioNotificacion no se arma el libro', () => {
  assert.throws(() => armarLibro('VENTA', '2026-12', [], certProveedor, opciones), ErrorLibro);
  assert.throws(() => armarLibro('VENTA', '2026-12', [ventas[0], ventas[0]], certProveedor, opciones), (e: Error) => e instanceof ErrorLibro && /repetido|33/.test(e.message));
  assert.throws(() => armarLibro('VENTA', '2026-13', ventas, certProveedor, opciones), ErrorLibro);
  assert.throws(() => armarLibro('VENTA', '12-2026', ventas, certProveedor, opciones), ErrorLibro);
  assert.throws(() => armarLibro('VENTA', '2026-12', ventas, certProveedor, { ...opciones, folioNotificacion: undefined }), (e: Error) => e instanceof ErrorLibro && /FolioNotificacion/.test(e.message));
});

test('IVA de uso común sin factor de proporcionalidad es un error explícito (el crédito no se puede calcular), no una omisión silenciosa', () => {
  const usoComun = [{ tipoDoc: 33, nroDoc: 32, fchDoc: '2026-12-02', mntNeto: 20000, ivaUsoComun: 3800, mntTotal: 23800 }];
  assert.throws(() => armarLibro('COMPRA', '2026-12', usoComun, certProveedor, opciones), (e: Error) => e instanceof ErrorLibro && /factor/i.test(e.message));
  assert.equal(validarContraXsd(armarLibro('COMPRA', '2026-12', usoComun, certProveedor, { ...opciones, factorProporcionalidad: 0.6 }), 'LibroCompraVenta').ok, true);
});

test('el período por defecto sale de las fechas de los documentos; con más de un mes o sin fechas se pide --periodo', () => {
  assert.equal(periodoDeDetalles(ventas), '2026-12');
  assert.throws(() => periodoDeDetalles([...ventas, { tipoDoc: 33, nroDoc: 9, fchDoc: '2026-11-30', mntTotal: 1 }]), (e: Error) => e instanceof ErrorLibro && /--periodo/.test(e.message));
  assert.throws(() => periodoDeDetalles([{ tipoDoc: 33, nroDoc: 9, anulado: true }]), /--periodo/);
});

test('un dato que el esquema del SII no admite (tipo de documento fuera del catálogo) se informa con el mensaje del XSD', () => {
  assert.throws(() => armarLibro('VENTA', '2026-12', [{ ...ventas[0], tipoDoc: 999 }], certProveedor, opciones), /esquema/i);
});

test('leerComprasJson acepta un arreglo o {compras, factorProporcionalidad} y rechaza campos desconocidos o mal tipados', () => {
  const a = leerComprasJson([{ tipoDoc: 33, nroDoc: 1, fchDoc: '2026-12-01', mntNeto: 100, mntIva: 19, mntTotal: 119 }]);
  assert.equal(a.detalles.length, 1);
  assert.equal(a.factorProporcionalidad, undefined);
  const b = leerComprasJson({ factorProporcionalidad: 0.6, compras: [{ tipoDoc: 33, nroDoc: 1, ivaUsoComun: 19, ivaNoRec: [{ codigo: 4, monto: 5 }], mntTotal: 119 }] });
  assert.equal(b.factorProporcionalidad, 0.6);
  assert.deepEqual(b.detalles[0].ivaNoRec, [{ codigo: 4, monto: 5 }]);
  assert.throws(() => leerComprasJson([{ tipoDoc: 33, nroDoc: 1, mntTotl: 5 }]), ErrorLibro);
  assert.throws(() => leerComprasJson([{ tipoDoc: '33', nroDoc: 1, mntTotal: 5 }]), ErrorLibro);
  assert.throws(() => leerComprasJson({ compras: [] }), ErrorLibro);
  // El ejemplo completo de arriba pasa por el esquema tal cual viene de un JSON.
  const desdeJson = leerComprasJson(JSON.parse(JSON.stringify({ compras, factorProporcionalidad: 0.6 })));
  const xml = armarLibro('COMPRA', '2026-12', desdeJson.detalles, certProveedor, { ...opciones, factorProporcionalidad: desdeJson.factorProporcionalidad });
  assert.equal(validarContraXsd(xml, 'LibroCompraVenta').ok, true);
});

// ---- Libro de ventas desde el lote de certificación ----

const texto = decodificarSet(readFileSync(new URL('../fixtures/certificacion/set-basico.txt', import.meta.url)));
let e: EscenarioWorker;
after(() => e?.deps.prisma.$disconnect());

async function loteEmitido() {
  e = await crearEscenario({ folios: null });
  for (const tipo of [33, 61] as const) {
    await cargarCaf(e.deps.prisma, e.empresa, crearCafDePrueba({ rut: RUT, tipo, desde: 1, hasta: 50 }), e.deps.llaveMaestra, 'certificacion', { alertar: e.deps.alertar, umbral: 0 });
  }
  const { setId, entradas } = entradasDeSet(leerSet(texto, { fechaEmision: '2026-12-06' }));
  return emitirLote(e.deps, e.empresa, entradas, { setId });
}

test('libro de ventas desde el trackId del lote: un detalle por documento con los montos del DTE guardado, válido y firmado', async () => {
  const lote = await loteEmitido();
  const xml = await libroDeVenta(e.deps, [lote.trackId], undefined, { folioNotificacion: 4223190 });
  const v = validarContraXsd(xml, 'LibroCompraVenta');
  assert.equal(v.ok, true, v.errores.join('|'));
  assert.equal(verificarFirmaXml(xml, 'LibroVentas'), true);
  assert.deepEqual(campo(xml, 'NroDoc'), ['1', '2', '1', '2']);
  assert.equal(campo(xml, 'PeriodoTributario')[0], '2026-12', 'sin --periodo se toma el mes de los documentos');
  // Caso 2 del set: factura de 2.168.926 (con IVA); caso 4: nota de crédito de 755.450 que referencia a la factura 2.
  const detalles = [...xml.matchAll(/<Detalle>[\s\S]*?<\/Detalle>/g)].map((m) => m[0]);
  assert.equal(detalles.length, 4);
  const d33b = detalles.find((d) => /<TpoDoc>33<\/TpoDoc><NroDoc>2<\/NroDoc>/.test(d))!;
  assert.equal(campo(d33b, 'MntTotal')[0], '2168926');
  assert.match(campo(d33b, 'RUTDoc')[0], /^\d+-[\dK]$/);
  assert.equal(campo(d33b, 'TasaImp')[0], '19');
  const d61b = detalles.find((d) => /<TpoDoc>61<\/TpoDoc><NroDoc>2<\/NroDoc>/.test(d))!;
  assert.equal(campo(d61b, 'MntTotal')[0], '755450');
  assert.equal(campo(d61b, 'TpoDocRef')[0], '33');
  assert.equal(campo(d61b, 'FolioDocRef')[0], '2');
  // Las sumas del libro cuadran con los documentos.
  assert.equal(campo(bloque(xml, 33), 'TotMntTotal')[0], String(campo(detalles.filter((d) => /<TpoDoc>33</.test(d)).join(''), 'MntTotal').reduce((s, n) => s + Number(n), 0)));
  assert.equal(campo(xml, 'FolioNotificacion')[0], '4223190');
  assert.equal(campo(xml, 'NroResol')[0], '0');
});

test('libro de ventas: un trackId desconocido falla y una factura de compra (46) se rechaza en vez de salir como venta común', async () => {
  await loteEmitido();
  await assert.rejects(libroDeVenta(e.deps, ['999999'], '2026-12', { folioNotificacion: 1 }), /999999/);
  const [dte] = leerEnvioDte(aIso88591(envioAjeno([dteAjeno(1)]))).dtes;
  assert.equal(detalleDeVenta(dte).tipoDoc, 33);
  assert.throws(() => detalleDeVenta({ ...dte, tipo: 46 }), (err: Error) => err instanceof ErrorLibro && /46/.test(err.message));
});
