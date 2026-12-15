import { ErrorEntrada } from './errores';

export type TipoDte = 33 | 34 | 46 | 56 | 61;

export interface Item {
  nombre: string;
  descripcion?: string;
  cantidad: number;
  precioUnitario: number;
  exento?: boolean;
  descuentoPorcentaje?: number;
  /** Unidad de medida (`UnmdItem`): el XSD admite como máximo 4 caracteres y nunca se recorta en silencio. */
  unidad?: string;
}

export interface Descuento {
  tipo: 'porcentaje' | 'monto';
  valor: number;
}

export interface Totales {
  montoNeto: number;
  montoExento: number;
  tasaIva: 19;
  iva: number;
  /** Retención de IVA (código 15 = IVA retenido total: la factura de compra y las notas que la corrigen). */
  retenciones: { tipo: number; tasa: number; monto: number }[];
  montoTotal: number;
  descuentoGlobalMonto: number;
  lineas: { montoItem: number; descuentoMonto: number }[];
}

export const TASA_IVA = 19;
// Código de impuesto «IVA retenido total» del formato DTE del SII, tabla de
// codificación de impuestos y retenciones (formato_dte_202602.pdf, índice 4):
// «15 — IVA retenido total: facturas de compra emitida (45, 46) y notas de crédito 60, 61».
const CODIGO_IVA_RETENIDO_TOTAL = 15;

// Cantidad: hasta 6 decimales; precio: hasta 4 (formato DTE, detalle). Aritmética
// entera con BigInt para no depender de errores de coma flotante (p. ej. 0,1 × 3).
const DEC_CANTIDAD = 6;
const DEC_PRECIO = 4;

/** Máximo que guarda la columna Documento.montoTotal (INT de Postgres): un monto mayor reventaría el INSERT. */
export const MONTO_MAXIMO = 2_147_483_647;

function aEscala(n: number, decimales: number, campo: string): bigint {
  const escalado = n * 10 ** decimales;
  // Más allá de 2^53 el número ya no es exacto (y Infinity ni siquiera pasa a BigInt): se rechaza.
  if (!Number.isFinite(escalado) || Math.abs(escalado) > Number.MAX_SAFE_INTEGER) {
    throw new ErrorEntrada(`${campo} es demasiado grande`, campo);
  }
  const redondeado = Math.round(escalado);
  if (Math.abs(escalado - redondeado) > 1e-6) {
    throw new ErrorEntrada(`${campo} admite como máximo ${decimales} decimales`, campo);
  }
  return BigInt(redondeado);
}

/** Redondeo «half up» de num/den (ambos positivos o cero). */
function divRedondeada(num: bigint, den: bigint): bigint {
  return (num * 2n + den) / (den * 2n);
}

function enteroPositivo(n: number, campo: string): void {
  if (!Number.isFinite(n) || n < 0) throw new ErrorEntrada(`${campo} no puede ser negativo`, campo);
}

export interface OpcionesTotales {
  /**
   * Admite un total en cero. Solo para una nota (56/61) que corrige únicamente texto (código de referencia 2):
   * no lleva montos. Cualquier otro documento con total cero sigue siendo un error. Quien lo pasa debe haber
   * comprobado `esCorreccionDeTexto` (armarDte y validarEntrada lo hacen; la ruta de emisión y el set de certificación la usan).
   */
  permitirTotalCero?: boolean;
  /**
   * Solo el lote de certificación: la nota (56/61) anula (código 1) un documento del lote cuyo total es 0 (una nota
   * que solo corrige texto), así que su copia también suma 0. Junto con `permitirTotalCero` admite ese total cero;
   * una anulación de un documento con monto que quede en 0 sigue siendo error. Quien lo pasa comprobó el total del
   * documento anulado (emitirLote). La API pública y el worker de emisión nunca lo pasan.
   */
  anulaDocumentoSinMonto?: boolean;
  /**
   * La nota (56/61) corrige una factura de compra (46), directamente o a través de otra nota: retiene el IVA igual
   * que ella (código 15). Quien lo pasa usa `retieneIvaTotal`. En los demás tipos no hace nada (la 46 siempre retiene).
   */
  retencionIvaTotal?: boolean;
}

/**
 * ¿Retiene el documento el IVA total (código 15)? La factura de compra (46) siempre; una nota (56/61) cuando referencia
 * una 46 o viene marcada con `retencionIvaTotal` (p. ej. la nota de débito que anula la nota de crédito de una 46).
 * Sin la retención el SII rechaza esas notas: «Datos de Impuesto Retenido No Corresponde» (visto en certificación).
 */
export function retieneIvaTotal(tipo: number, referencias?: { tipoDoc: number | 'SET' }[], marca?: boolean): boolean {
  if (tipo === 46) return true;
  if (tipo !== 56 && tipo !== 61) return false;
  return marca === true || (referencias ?? []).some((r) => r.tipoDoc === 46);
}

/**
 * ¿Es una nota (56/61) cuyas referencias a documentos son todas de código 2 (corrige texto)? La referencia al
 * set de pruebas del SII (`SET`) no es un documento y no cuenta. Sin al menos una referencia real no lo es.
 */
export function esCorreccionDeTexto(tipo: number, referencias?: { tipoDoc: number | 'SET'; codigo?: number }[]): boolean {
  if (tipo !== 56 && tipo !== 61) return false;
  const reales = (referencias ?? []).filter((r) => r.tipoDoc !== 'SET');
  return reales.length > 0 && reales.every((r) => r.codigo === 2);
}

/** ¿Es una nota (56/61) cuyas referencias a documentos son todas de código 1 (anula)? */
export function esAnulacionDeDocumento(tipo: number, referencias?: { tipoDoc: number | 'SET'; codigo?: number }[]): boolean {
  if (tipo !== 56 && tipo !== 61) return false;
  const reales = (referencias ?? []).filter((r) => r.tipoDoc !== 'SET');
  return reales.length > 0 && reales.every((r) => r.codigo === 1);
}

/**
 * ¿Admite el documento un total en cero? Solo la nota que corrige texto y, en el lote de certificación, la que anula
 * un documento que ya era de total 0 (`anulaDocumentoSinMonto`). Es la única puerta al total cero.
 */
export function totalCeroAdmitido(tipo: number, referencias: { tipoDoc: number | 'SET'; codigo?: number }[] | undefined, opciones: OpcionesTotales): boolean {
  if (!opciones.permitirTotalCero) return false;
  return esCorreccionDeTexto(tipo, referencias) || (opciones.anulaDocumentoSinMonto === true && esAnulacionDeDocumento(tipo, referencias));
}

export function calcularTotales(tipo: TipoDte, items: Item[], descuentoGlobal?: Descuento, opciones: OpcionesTotales = {}): Totales {
  if (items.length === 0) throw new ErrorEntrada('el documento necesita al menos un ítem', 'items');
  if (items.length > 60) throw new ErrorEntrada('el SII admite como máximo 60 líneas de detalle', 'items');

  const lineas: Totales['lineas'] = [];
  let afectoBruto = 0;
  let exento = 0;

  items.forEach((it, i) => {
    const campo = `items[${i}]`;
    if (!Number.isFinite(it.cantidad) || it.cantidad <= 0) throw new ErrorEntrada('la cantidad debe ser mayor que cero', `${campo}.cantidad`);
    enteroPositivo(it.precioUnitario, `${campo}.precioUnitario`);
    const esExento = it.exento === true;
    if (tipo === 34 && !esExento) {
      throw new ErrorEntrada('en la factura exenta (34) todos los ítems deben ser exentos', `${campo}.exento`);
    }
    // monto de la línea = round(cantidad × precio), exacto.
    const q = aEscala(it.cantidad, DEC_CANTIDAD, `${campo}.cantidad`);
    const p = aEscala(it.precioUnitario, DEC_PRECIO, `${campo}.precioUnitario`);
    const bruto = Number(divRedondeada(q * p, 10n ** BigInt(DEC_CANTIDAD + DEC_PRECIO)));
    if (bruto > MONTO_MAXIMO) throw new ErrorEntrada(`el monto de la línea supera el máximo admitido (${MONTO_MAXIMO})`, `${campo}.precioUnitario`);
    let descuento = 0;
    if (it.descuentoPorcentaje !== undefined) {
      if (!(it.descuentoPorcentaje >= 0 && it.descuentoPorcentaje <= 100)) {
        throw new ErrorEntrada('el descuento debe estar entre 0 y 100 %', `${campo}.descuentoPorcentaje`);
      }
      const pct = aEscala(it.descuentoPorcentaje, 2, `${campo}.descuentoPorcentaje`);
      descuento = Number(divRedondeada(BigInt(bruto) * pct, 10000n));
    }
    const montoItem = bruto - descuento;
    lineas.push({ montoItem, descuentoMonto: descuento });
    if (esExento) exento += montoItem;
    else afectoBruto += montoItem;
  });

  let descuentoGlobalMonto = 0;
  if (descuentoGlobal) {
    if (afectoBruto === 0) throw new ErrorEntrada('el descuento global se aplica sobre los ítems afectos y no hay ninguno', 'descuentoGlobal');
    enteroPositivo(descuentoGlobal.valor, 'descuentoGlobal.valor');
    if (descuentoGlobal.tipo === 'porcentaje') {
      if (descuentoGlobal.valor > 100) throw new ErrorEntrada('el descuento global no puede pasar de 100 %', 'descuentoGlobal.valor');
      const pct = aEscala(descuentoGlobal.valor, 2, 'descuentoGlobal.valor');
      descuentoGlobalMonto = Number(divRedondeada(BigInt(afectoBruto) * pct, 10000n));
    } else {
      if (!Number.isInteger(descuentoGlobal.valor)) throw new ErrorEntrada('el descuento global en monto debe ser entero', 'descuentoGlobal.valor');
      descuentoGlobalMonto = descuentoGlobal.valor;
    }
    if (descuentoGlobalMonto > afectoBruto) throw new ErrorEntrada('el descuento global supera el monto afecto', 'descuentoGlobal.valor');
  }

  if (afectoBruto > MONTO_MAXIMO || exento > MONTO_MAXIMO) throw new ErrorEntrada(`el monto total supera el máximo admitido (${MONTO_MAXIMO})`, 'montoTotal');
  const montoNeto = afectoBruto - descuentoGlobalMonto;
  const iva = Number(divRedondeada(BigInt(montoNeto) * BigInt(TASA_IVA), 100n));
  const retenciones: Totales['retenciones'] = [];
  let montoTotal = montoNeto + exento + iva;
  if ((tipo === 46 || ((tipo === 56 || tipo === 61) && opciones.retencionIvaTotal === true)) && iva > 0) {
    // Factura de compra con retención TOTAL: el comprador retiene todo el IVA y
    // lo declara él, así que el proveedor recibe solo el neto (más lo exento).
    // Las notas que la corrigen retienen igual (si no, el SII las rechaza).
    retenciones.push({ tipo: CODIGO_IVA_RETENIDO_TOTAL, tasa: TASA_IVA, monto: iva });
    montoTotal -= iva;
  }
  if (montoTotal < 0 || (montoTotal === 0 && !(opciones.permitirTotalCero && (tipo === 56 || tipo === 61)))) throw new ErrorEntrada('el monto total debe ser mayor que cero', 'items');
  if (montoTotal > MONTO_MAXIMO) throw new ErrorEntrada(`el monto total supera el máximo admitido (${MONTO_MAXIMO})`, 'montoTotal');

  return { montoNeto, montoExento: exento, tasaIva: TASA_IVA, iva, retenciones, montoTotal, descuentoGlobalMonto, lineas };
}
