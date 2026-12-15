import { z } from 'zod';
import type { Almacen } from '../almacen';
import { certificadoDeEmpresa } from '../emision/certificados';
import type { Empresa, PrismaClient } from '../generated/prisma/client';
import { leerEnvioDte, type DteLeido } from '../recepcion/leer-envio';
import { normalizarRut } from '../rut';
import type { Certificado } from '../sii/certificado';
import { aIso88591 } from '../sii/codificacion';
import { firmarReferencia } from '../sii/firma';
import { validarContraXsd } from '../sii/validar-xsd';
import { hijos, parsearDom, ruta } from '../sii/verificar-firma';
import { asegurarLineasCortas, el, elLn, fechaHoraChile, unirLineas } from '../sii/xml';
import { documentosDeEnvios } from './envios';

// Libros de compra y de venta (IECV) de la certificación. Se arman con TipoLibro ESPECIAL, TipoEnvio TOTAL y el
// FolioNotificacion del set (el número de atención que entrega el SII), y se validan contra el XSD oficial
// LibroCV_v10.xsd antes de salir: lo que no pasa acá el SII lo rechaza sin explicar por qué.
// VERIFICAR (con el set real, que se baja al final): qué documentos y casos exige el set de compras, el valor exacto
// de FolioNotificacion y el período; todo lo que sigue es la estructura que el XSD admite, no lo que el set pide.

export class ErrorLibro extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorLibro';
  }
}

const DECLARACION = '<?xml version="1.0" encoding="ISO-8859-1"?>\n';
const NS = 'xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.sii.cl/SiiDte LibroCV_v10.xsd"';
const TASA_IVA = 19;

/** Una línea del libro (los campos del <Detalle> del XSD, en camelCase). Todos los montos son enteros en pesos. */
export interface DetalleLibro {
  tipoDoc: number;
  nroDoc: number;
  /** Documento anulado: solo se informa su identificación (el SII no pide más). */
  anulado?: boolean;
  tasaImp?: number;
  numInt?: string;
  indServicio?: 1 | 2 | 3;
  indSinCosto?: 1;
  fchDoc?: string;
  /** RUT de la contraparte: el receptor en ventas, el proveedor en compras. */
  rutDoc?: string;
  rznSoc?: string;
  tpoDocRef?: number;
  folioDocRef?: number;
  mntExe?: number;
  mntNeto?: number;
  mntIva?: number;
  mntActivoFijo?: number;
  mntIvaActivoFijo?: number;
  /** IVA no recuperable por código (1 a 4 y 9). */
  ivaNoRec?: { codigo: 1 | 2 | 3 | 4 | 9; monto: number }[];
  ivaUsoComun?: number;
  otrosImp?: { codigo: number; tasa?: number; monto: number }[];
  ivaRetTotal?: number;
  ivaRetParcial?: number;
  mntTotal?: number;
}

export interface OpcionesLibro {
  empresa: { rut: string; resolucionNumero: number; resolucionFecha: Date | string };
  /** Número que el SII entrega con el set. Obligatorio en un libro ESPECIAL. */
  folioNotificacion?: number;
  tipoLibro?: 'ESPECIAL' | 'MENSUAL';
  /** Factor de proporcionalidad del IVA de uso común (por ejemplo 0.6): da el crédito del período. */
  factorProporcionalidad?: number;
  ahora: Date;
}

/**
 * Período por defecto: el mes de las fechas de los documentos (AAAA-MM). Con más de un mes, o sin fechas (todos
 * anulados), no se adivina: se pide `--periodo`.
 * VERIFICAR: que el período del libro de certificación sea el de los documentos y no otro que fije el set.
 */
export function periodoDeDetalles(documentos: DetalleLibro[]): string {
  const meses = [...new Set(documentos.flatMap((d) => (d.fchDoc ? [d.fchDoc.slice(0, 7)] : [])))];
  if (meses.length !== 1) throw new ErrorLibro(`${meses.length === 0 ? 'los documentos no traen fecha' : `los documentos son de varios meses (${meses.sort().join(', ')})`}: indicar el período con --periodo AAAA-MM`);
  return meses[0];
}

const suma = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
const positivos = (xs: (number | undefined)[]): number[] => xs.filter((x): x is number => x !== undefined && x > 0);
const cuenta = (xs: (number | undefined)[]): number | undefined => positivos(xs).length || undefined;
const tasa = (n: number): string => String(Number(n.toFixed(2)));

function fechaIso(f: Date | string): string {
  return typeof f === 'string' ? f : f.toISOString().slice(0, 10);
}

function detalleXml(d: DetalleLibro): string {
  if (d.anulado) return el('Detalle', [el('TpoDoc', d.tipoDoc), el('NroDoc', d.nroDoc), el('Anulado', 'A')]);
  // El SII exige al menos uno de MntNeto, MntExe o MntIVA (LBR-3): una nota de total 0 (corrección de texto o su
  // anulación) no trae ninguno, así que se informa MntExe en 0 explícito. No cambia los totales (suma 0 y no cuenta en TotOpExe).
  const sinMonto = !((d.mntNeto ?? 0) > 0 || (d.mntExe ?? 0) > 0 || (d.mntIva ?? 0) > 0);
  const mntExe = sinMonto ? 0 : d.mntExe;
  return el('Detalle', [
    el('TpoDoc', d.tipoDoc),
    el('NroDoc', d.nroDoc),
    el('TasaImp', d.tasaImp !== undefined ? tasa(d.tasaImp) : undefined),
    el('NumInt', d.numInt),
    el('IndServicio', d.indServicio),
    el('IndSinCosto', d.indSinCosto),
    el('FchDoc', d.fchDoc),
    el('RUTDoc', d.rutDoc),
    el('RznSoc', d.rznSoc),
    el('TpoDocRef', d.tpoDocRef),
    el('FolioDocRef', d.folioDocRef),
    el('MntExe', mntExe),
    el('MntNeto', d.mntNeto),
    el('MntIVA', d.mntIva),
    el('MntActivoFijo', d.mntActivoFijo),
    el('MntIVAActivoFijo', d.mntIvaActivoFijo),
    ...(d.ivaNoRec ?? []).map((n) => el('IVANoRec', [el('CodIVANoRec', n.codigo), el('MntIVANoRec', n.monto)])),
    el('IVAUsoComun', d.ivaUsoComun),
    ...(d.otrosImp ?? []).map((o) => el('OtrosImp', [el('CodImp', o.codigo), el('TasaImp', o.tasa !== undefined ? tasa(o.tasa) : undefined), el('MntImp', o.monto)])),
    el('IVARetTotal', d.ivaRetTotal),
    el('IVARetParcial', d.ivaRetParcial),
    el('MntTotal', d.mntTotal),
  ]);
}

/** Totales de control por tipo de documento: el SII los compara con la suma de los detalles. */
function totalesDeTipo(tipo: 'COMPRA' | 'VENTA', tpoDoc: number, filas: DetalleLibro[], factor: number | undefined): string {
  const vivos = filas.filter((f) => !f.anulado);
  const anulados = filas.length - vivos.length;
  const monto = (campo: (f: DetalleLibro) => number | undefined) => suma(vivos.map((f) => campo(f) ?? 0));
  const opsActivoFijo = cuenta(vivos.map((f) => f.mntActivoFijo ?? f.mntIvaActivoFijo));
  const opsUsoComun = cuenta(vivos.map((f) => f.ivaUsoComun));
  const totalUsoComun = monto((f) => f.ivaUsoComun);
  const codigosNoRec = [...new Set(vivos.flatMap((f) => (f.ivaNoRec ?? []).map((n) => n.codigo)))].sort((a, b) => a - b);
  const codigosImp = [...new Set(vivos.flatMap((f) => (f.otrosImp ?? []).map((o) => o.codigo)))].sort((a, b) => a - b);
  const opsRetTotal = cuenta(vivos.map((f) => f.ivaRetTotal));
  const opsRetParcial = cuenta(vivos.map((f) => f.ivaRetParcial));
  return el('TotalesPeriodo', [
    el('TpoDoc', tpoDoc),
    // VERIFICAR: se cuenta como «documento» también a los anulados (TotAnulado es el subconjunto anulado).
    el('TotDoc', filas.length),
    el('TotAnulado', anulados || undefined),
    el('TotOpExe', cuenta(vivos.map((f) => f.mntExe))),
    el('TotMntExe', monto((f) => f.mntExe)),
    el('TotMntNeto', monto((f) => f.mntNeto)),
    // Operaciones con IVA recuperable: columna propia del libro de compras.
    // VERIFICAR: la definición exacta de TotOpIVARec (hoy: documentos no anulados con MntIVA > 0). Si el set de compras
    // incluye casos de IVA no recuperable o de uso común, mirar contra la web de certificación si esos cuentan aquí.
    tipo === 'COMPRA' ? el('TotOpIVARec', cuenta(vivos.map((f) => f.mntIva))) : undefined,
    el('TotMntIVA', monto((f) => f.mntIva)),
    el('TotOpActivoFijo', opsActivoFijo),
    opsActivoFijo ? el('TotMntActivoFijo', monto((f) => f.mntActivoFijo)) : undefined,
    opsActivoFijo ? el('TotMntIVAActivoFijo', monto((f) => f.mntIvaActivoFijo)) : undefined,
    ...codigosNoRec.map((c) => {
      const con = vivos.flatMap((f) => (f.ivaNoRec ?? []).filter((n) => n.codigo === c));
      return el('TotIVANoRec', [el('CodIVANoRec', c), el('TotOpIVANoRec', con.length), el('TotMntIVANoRec', suma(con.map((n) => n.monto)))]);
    }),
    el('TotOpIVAUsoComun', opsUsoComun),
    opsUsoComun ? el('TotIVAUsoComun', totalUsoComun) : undefined,
    // `armarLibro` ya exigió el factor cuando hay IVA de uso común: sin él no hay crédito que calcular.
    opsUsoComun && factor !== undefined ? el('FctProp', factor.toFixed(3)) : undefined,
    opsUsoComun && factor !== undefined ? el('TotCredIVAUsoComun', Math.round(totalUsoComun * factor)) : undefined,
    ...codigosImp.map((c) => {
      const con = vivos.flatMap((f) => (f.otrosImp ?? []).filter((o) => o.codigo === c));
      return el('TotOtrosImp', [el('CodImp', c), el('TotMntImp', suma(con.map((o) => o.monto)))]);
    }),
    el('TotOpIVARetTotal', opsRetTotal),
    opsRetTotal ? el('TotIVARetTotal', monto((f) => f.ivaRetTotal)) : undefined,
    el('TotOpIVARetParcial', opsRetParcial),
    opsRetParcial ? el('TotIVARetParcial', monto((f) => f.ivaRetParcial)) : undefined,
    el('TotMntTotal', monto((f) => f.mntTotal)),
  ]);
}

/**
 * Libro de compras o de ventas firmado y validado contra LibroCV_v10.xsd. `documentos` son las líneas del libro
 * (ver `detalleDeVenta` para los emitidos y `leerComprasJson` para las compras del set).
 * Se agregó el parámetro `opciones` a los cuatro del diseño: la carátula necesita la resolución de la empresa, el
 * FolioNotificacion del set y la hora de la firma, que el certificado no trae.
 */
export function armarLibro(tipo: 'COMPRA' | 'VENTA', periodo: string, documentos: DetalleLibro[], cert: Certificado, opciones: OpcionesLibro): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodo)) throw new ErrorLibro(`período inválido «${periodo}»: se espera AAAA-MM`);
  if (documentos.length === 0) throw new ErrorLibro('el libro necesita al menos un documento');
  const tipoLibro = opciones.tipoLibro ?? 'ESPECIAL';
  if (tipoLibro === 'ESPECIAL' && opciones.folioNotificacion === undefined) throw new ErrorLibro('un libro ESPECIAL necesita el FolioNotificacion que entrega el set del SII');
  const vistos = new Set<string>();
  for (const d of documentos) {
    const clave = `${d.tipoDoc}-${d.nroDoc}`;
    if (vistos.has(clave)) throw new ErrorLibro(`documento repetido en el libro: tipo ${d.tipoDoc} folio ${d.nroDoc}`);
    vistos.add(clave);
    if (!d.anulado && d.mntTotal === undefined) throw new ErrorLibro(`el documento tipo ${d.tipoDoc} folio ${d.nroDoc} no trae mntTotal`);
  }
  if (documentos.some((d) => !d.anulado && (d.ivaUsoComun ?? 0) > 0) && opciones.factorProporcionalidad === undefined) {
    // VERIFICAR: que el SII exija FctProp/TotCredIVAUsoComun con IVA de uso común (el XSD los deja opcionales); se pide
    // el factor para no mandar un libro cuyo crédito del período queda sin calcular.
    throw new ErrorLibro('hay IVA de uso común: falta el factor de proporcionalidad (en el JSON de compras: "factorProporcionalidad")');
  }
  const tipos = [...new Set(documentos.map((d) => d.tipoDoc))].sort((a, b) => a - b);
  const id = tipo === 'VENTA' ? 'LibroVentas' : 'LibroCompras';
  const sobre =
    // Saltos de línea entre etiquetas ANTES de firmar (el SII rechaza líneas de 4090+ caracteres).
    `<LibroCompraVenta ${NS} version="1.0">\n<EnvioLibro ID="${id}">\n` +
    elLn('Caratula', [
      el('RutEmisorLibro', normalizarRut(opciones.empresa.rut)),
      el('RutEnvia', cert.rutTitular),
      el('PeriodoTributario', periodo),
      el('FchResol', fechaIso(opciones.empresa.resolucionFecha)),
      el('NroResol', opciones.empresa.resolucionNumero),
      el('TipoOperacion', tipo),
      el('TipoLibro', tipoLibro),
      el('TipoEnvio', 'TOTAL'),
      el('FolioNotificacion', opciones.folioNotificacion),
    ]) +
    '\n' +
    elLn('ResumenPeriodo', tipos.map((t) => totalesDeTipo(tipo, t, documentos.filter((d) => d.tipoDoc === t), opciones.factorProporcionalidad))) +
    '\n' +
    unirLineas([...documentos.map(detalleXml), el('TmstFirma', fechaHoraChile(opciones.ahora))]) +
    '\n</EnvioLibro>\n</LibroCompraVenta>';
  const xml = DECLARACION + firmarReferencia(sobre, id, cert, { transformacion: 'enveloped' });
  aIso88591(xml); // lo que no cabe en ISO-8859-1 el SII tampoco lo acepta: falla aquí con un mensaje claro
  const v = validarContraXsd(xml, 'LibroCompraVenta');
  if (!v.ok) throw new ErrorLibro(`el libro no pasa el esquema del SII: ${v.errores.slice(0, 3).join(' | ')}`);
  asegurarLineasCortas(xml);
  return xml;
}

// ---- Ventas: los documentos del lote de certificación ----

const FOLIO_VALIDO = /^[1-9]\d{0,9}$/;

/** Línea del libro de ventas de un DTE emitido (montos del XML guardado: el `Documento` solo guarda el total). */
export function detalleDeVenta(dte: DteLeido): DetalleLibro {
  // VERIFICAR: una factura de compra (46) la emite la empresa como COMPRADORA: va en el libro de COMPRAS (con IVA
  // retenido), no en el de ventas. Se rechaza en vez de dejarla pasar como una venta común.
  if (dte.tipo === 46) throw new ErrorLibro(`la factura de compra ${dte.folio} (tipo 46) va en el libro de compras (agregarla en el JSON de compras con ivaRetTotal), no en el de ventas`);
  const cuerpo = parsearDom(dte.xml).documentElement!;
  const doc = hijos(cuerpo, 'Documento')[0] ?? hijos(cuerpo, 'Exportaciones')[0] ?? hijos(cuerpo, 'Liquidacion')[0];
  const rznSoc = ruta(doc, 'Encabezado', 'Receptor', 'RznSocRecep')?.textContent?.trim();
  // Una nota lleva el documento que corrige; la referencia «SET» de la certificación no es un documento.
  const ref = hijos(doc, 'Referencia')
    .map((r) => ({ tipo: Number(ruta(r, 'TpoDocRef')?.textContent), folio: ruta(r, 'FolioRef')?.textContent?.trim() ?? '' }))
    .find((r) => Number.isInteger(r.tipo) && r.tipo > 0 && FOLIO_VALIDO.test(r.folio));
  const n = (v: bigint | null): number | undefined => (v === null ? undefined : Number(v));
  const exento = n(dte.montoExento);
  const iva = n(dte.montoIva);
  return {
    tipoDoc: dte.tipo,
    nroDoc: dte.folio,
    tasaImp: iva !== undefined && iva > 0 ? TASA_IVA : undefined,
    fchDoc: dte.fechaEmision,
    rutDoc: dte.rutReceptor,
    rznSoc: rznSoc ? rznSoc.slice(0, 50) : undefined,
    // VERIFICAR: las notas (61) y los débitos (56) van con monto POSITIVO, cada uno en su propio tipo. Si la web de
    // certificación rechaza los totales del libro de ventas, la alternativa es el signo negativo para TpoDoc 61.
    tpoDocRef: ref?.tipo,
    folioDocRef: ref ? Number(ref.folio) : undefined,
    mntExe: exento !== undefined && exento > 0 ? exento : undefined,
    mntNeto: n(dte.montoNeto),
    mntIva: iva,
    mntTotal: Number(dte.montoTotal),
  };
}

export type DependenciasLibro = {
  prisma: Pick<PrismaClient, 'envio'>;
  almacen: Almacen;
  reloj: () => Date;
  llaveMaestra: Buffer;
};

/** Libro de ventas con los documentos de esos envíos (por trackId). */
export async function libroDeVenta(deps: DependenciasLibro, trackIds: string[], periodo: string | undefined, o: { folioNotificacion?: number }): Promise<string> {
  const { empresa, documentos } = await documentosDeEnvios(deps, trackIds);
  if (documentos.length === 0) throw new ErrorLibro('los envíos indicados no tienen documentos con folio');
  // Cada envío se lee una vez: los montos de cada DTE salen del XML guardado (verificado como cualquier envío).
  const leidos = new Map<string, Map<string, DteLeido>>();
  const filas = documentos.map(({ documento, envioXml }) => {
    let porClave = leidos.get(envioXml);
    if (!porClave) {
      porClave = new Map(leerEnvioDte(aIso88591(envioXml)).dtes.map((d) => [`${d.tipo}-${d.folio}`, d]));
      leidos.set(envioXml, porClave);
    }
    const dte = porClave.get(`${documento.tipo}-${documento.folio}`);
    if (!dte) throw new ErrorLibro(`el envío guardado no trae el documento ${documento.tipo}-${documento.folio}`);
    return detalleDeVenta(dte);
  });
  const cert = certificadoDeEmpresa(empresa, deps.llaveMaestra);
  return armarLibro('VENTA', periodo ?? periodoDeDetalles(filas), filas, cert, { empresa, folioNotificacion: o.folioNotificacion, ahora: deps.reloj() });
}

// ---- Compras: el JSON con las compras que pide el set ----

const monto = z.number().int();
const montoPositivo = z.number().int().nonnegative();
const esquemaDetalle = z.strictObject({
  tipoDoc: z.number().int().positive(),
  nroDoc: z.number().int().positive(),
  anulado: z.boolean().optional(),
  tasaImp: z.number().min(0).max(100).optional(),
  numInt: z.string().max(10).optional(),
  indServicio: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  indSinCosto: z.literal(1).optional(),
  fchDoc: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  rutDoc: z.string().optional(),
  rznSoc: z.string().max(50).optional(),
  tpoDocRef: z.number().int().positive().optional(),
  folioDocRef: z.number().int().positive().optional(),
  mntExe: monto.optional(),
  mntNeto: monto.optional(),
  mntIva: monto.optional(),
  mntActivoFijo: montoPositivo.optional(),
  mntIvaActivoFijo: montoPositivo.optional(),
  ivaNoRec: z.array(z.strictObject({ codigo: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(9)]), monto: montoPositivo })).max(5).optional(),
  ivaUsoComun: montoPositivo.optional(),
  otrosImp: z.array(z.strictObject({ codigo: z.number().int().positive(), tasa: z.number().min(0).max(100).optional(), monto: monto })).max(20).optional(),
  ivaRetTotal: montoPositivo.optional(),
  ivaRetParcial: montoPositivo.optional(),
  mntTotal: monto.optional(),
});
const esquemaCompras = z.union([
  z.array(esquemaDetalle).min(1),
  z.strictObject({ compras: z.array(esquemaDetalle).min(1), factorProporcionalidad: z.number().gt(0).lt(100).optional() }),
]);

/**
 * Lee las compras del set (JSON: un arreglo de líneas o `{ compras, factorProporcionalidad }`). Los nombres son los
 * del <Detalle> del XSD en camelCase; un campo desconocido es un error (un tipeo no puede perderse en silencio).
 */
export function leerComprasJson(json: unknown): { detalles: DetalleLibro[]; factorProporcionalidad?: number } {
  const r = esquemaCompras.safeParse(json);
  if (!r.success) {
    const motivo = r.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'raíz'}: ${i.message}`).join('; ');
    throw new ErrorLibro(`el JSON de compras no es válido: ${motivo}`);
  }
  return Array.isArray(r.data) ? { detalles: r.data } : { detalles: r.data.compras, factorProporcionalidad: r.data.factorProporcionalidad };
}

/** Libro de compras con las compras del JSON, firmado por la empresa. */
export function libroDeCompra(deps: Pick<DependenciasLibro, 'reloj' | 'llaveMaestra'>, empresa: Empresa, json: unknown, periodo: string | undefined, o: { folioNotificacion?: number }): string {
  const { detalles, factorProporcionalidad } = leerComprasJson(json);
  const cert = certificadoDeEmpresa(empresa, deps.llaveMaestra);
  return armarLibro('COMPRA', periodo ?? periodoDeDetalles(detalles), detalles, cert, { empresa, folioNotificacion: o.folioNotificacion, factorProporcionalidad, ahora: deps.reloj() });
}
