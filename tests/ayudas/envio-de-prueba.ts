import { armarDte, type EntradaDocumento } from '../../src/sii/dte';
import { armarEnvio, type Caratula } from '../../src/sii/envio';
import { leerCaf, type CafLeido } from '../../src/sii/caf';
import { leerPfx, type Certificado } from '../../src/sii/certificado';
import { firmarReferencia } from '../../src/sii/firma';
import { generarTed } from '../../src/sii/ted';
import { el } from '../../src/sii/xml';
import type { EmpresaEmisora } from '../../src/db';
import { crearCafDePrueba } from './caf-de-prueba';
import { crearPfxDePrueba } from './pfx-de-prueba';

// Fabrica envíos «de otro emisor» con los mismos ayudantes de la etapa 1 (pfx y CAF de
// prueba): así no se commitea ningún documento real de terceros.

export const RUT_EMPRESA = '76222222-1';
export const RUT_PROVEEDOR = '76555444-3';
export const AHORA = new Date('2026-12-06T15:30:00Z');

const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2030-01-01') });
export const certProveedor: Certificado = leerPfx(pfx, clave);

export const proveedor: EmpresaEmisora = {
  rut: RUT_PROVEEDOR, razonSocial: 'Servicios Peñalolén Ltda', giro: 'Servicios', acteco: [620100], direccion: 'Av. Grecia 1234',
  comuna: 'Peñalolén', ciudad: 'Santiago', resolucionNumero: 80, resolucionFecha: new Date('2020-01-01'), ambiente: 'certificacion',
};

export function cafProveedor(tipo: number): CafLeido {
  return leerCaf(crearCafDePrueba({ rut: RUT_PROVEEDOR, tipo, desde: 1, hasta: 100, razonSocial: proveedor.razonSocial }));
}

export function entradaPara(tipo: 33 | 34 = 33, precio = 100000): EntradaDocumento {
  return {
    tipo,
    fechaEmision: '2026-12-06',
    receptor: { rut: RUT_EMPRESA, razonSocial: 'Empresa de Prueba SpA', giro: 'Servicios de software', direccion: 'Av. Providencia 1234', comuna: 'Providencia', ciudad: 'Santiago' },
    items: [{ nombre: 'Servicio de soporte', cantidad: 1, precioUnitario: precio, exento: tipo === 34 }],
  };
}

export function dteAjeno(folio: number, tipo: 33 | 34 = 33, precio = 100000, empresa: EmpresaEmisora = proveedor): string {
  return armarDte(entradaPara(tipo, precio), empresa, folio, cafProveedor(tipo), certProveedor, AHORA);
}

/**
 * Factura exenta por un monto que el emisor propio nunca emitiría (armarDte topa en
 * 2.147.483.647): la hacemos a mano con las mismas piezas para probar montos ajenos de 10 dígitos.
 */
export function dteMontoGrande(folio: number, monto: number): string {
  const e = entradaPara(34);
  const ted = generarTed(
    { rutEmisor: RUT_PROVEEDOR, tipo: 34, folio, fechaEmision: e.fechaEmision, rutReceptor: RUT_EMPRESA, razonSocialReceptor: e.receptor.razonSocial, montoTotal: monto, primerItem: 'Servicio de soporte', timbradoEl: AHORA },
    cafProveedor(34),
  );
  const id = `T34F${folio}`;
  const encabezado = el('Encabezado', [
    el('IdDoc', [el('TipoDTE', 34), el('Folio', folio), el('FchEmis', e.fechaEmision)]),
    el('Emisor', [el('RUTEmisor', RUT_PROVEEDOR), el('RznSoc', proveedor.razonSocial), el('GiroEmis', proveedor.giro), el('Acteco', 620100), el('DirOrigen', proveedor.direccion), el('CmnaOrigen', proveedor.comuna), el('CiudadOrigen', proveedor.ciudad)]),
    el('Receptor', [el('RUTRecep', RUT_EMPRESA), el('RznSocRecep', e.receptor.razonSocial)]),
    el('Totales', [el('MntExe', monto), el('MntTotal', monto)]),
  ]);
  const detalle = el('Detalle', [el('NroLinDet', 1), el('IndExe', 1), el('NmbItem', 'Servicio de soporte'), el('QtyItem', 1), el('PrcItem', monto), el('MontoItem', monto)]);
  const dte = `<DTE xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="1.0"><Documento ID="${id}">${encabezado}${detalle}${ted}<TmstFirma>2026-12-06T12:30:00</TmstFirma></Documento></DTE>`;
  return firmarReferencia(dte, id, certProveedor);
}

export function caratulaPara(over: Partial<Caratula> = {}): Caratula {
  // Un envío de intercambio va dirigido al receptor (nosotros), no al SII.
  return { rutEmisor: RUT_PROVEEDOR, rutEnvia: '11111111-1', rutReceptor: RUT_EMPRESA, fechaResolucion: '2020-01-01', numeroResolucion: 80, ...over };
}

export function envioAjeno(dtes: string[], over: Partial<Caratula> = {}): string {
  return armarEnvio(dtes, caratulaPara(over), certProveedor, AHORA);
}

/** n facturas con UN solo CAF (generar uno por DTE haría la prueba lenta sin aportar nada). */
export function dtesAjenos(n: number): string[] {
  const caf = leerCaf(crearCafDePrueba({ rut: RUT_PROVEEDOR, tipo: 33, desde: 1, hasta: n + 10, razonSocial: proveedor.razonSocial }));
  return Array.from({ length: n }, (_, i) => armarDte(entradaPara(33, 1000 + i), proveedor, i + 1, caf, certProveedor, AHORA));
}

/**
 * Un DTE firmado al estilo de otros proveedores: raíz con SOLO el xmlns del SII (sin xmlns:xsi) y la <Reference> con C14N
 * (como firmaba nuestro armarDte con 6b2046b). Para probar que recepción acepta ambos estilos.
 */
export function dteAjenoFirmadoSoloDefault(folio: number, tipo: 33 | 34 = 33, precio = 100000): string {
  const nuevo = armarDte(entradaPara(tipo, precio), proveedor, folio, cafProveedor(tipo), certProveedor, AHORA);
  const id = `T${tipo}F${folio}`;
  const documento = /<Documento ID="[^"]+">[\s\S]*<\/Documento>/.exec(nuevo)![0];
  return firmarReferencia(`<DTE xmlns="http://www.sii.cl/SiiDte" version="1.0">\n${documento}\n</DTE>`, id, certProveedor);
}
