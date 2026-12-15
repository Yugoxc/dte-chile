import type { Item, TipoDte } from '../emision/montos';
import { fechaChile } from '../emision/validacion';
import type { EntradaDocumento, Referencia } from '../sii/dte';

// Lector del archivo de «set de pruebas» que el SII entrega para certificar la emisión de DTE.
// Verificado contra un set real que entregó el SII (archivo de texto en Latin-1): nombres de
// documento, forma de la referencia («CORRESPONDIENTE A CASO»), tablas con y sin CANTIDAD o UNIDAD MEDIDA, devoluciones
// con solo la cantidad y notas con solo el valor unitario. Quedan como VERIFICAR únicamente las decisiones que el
// archivo no resuelve (el receptor y la línea de la nota que solo corrige texto).

/** El archivo trae un caso de un tipo que sí emitimos, pero con datos que no se pueden interpretar. */
export class ErrorSet extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorSet';
  }
}

export interface CasoSet {
  /** Identificador del caso tal como figura en el archivo (`CASO 4223190-3` → `4223190-3`). */
  numero: string;
  tipo: TipoDte;
  entrada: EntradaDocumento;
  /** Caso al que apunta una nota; su folio real se conoce recién al reservar los folios. */
  referenciaCaso?: string;
}

export interface OpcionesSet {
  /** AAAA-MM-DD; el texto del set no trae fechas. Por defecto, hoy en Chile. */
  fechaEmision?: string;
  /** El set tampoco nombra al receptor. */
  receptor?: EntradaDocumento['receptor'];
}

// VERIFICAR: el SII no fija el receptor de las pruebas. Se usa el RUT genérico 66666666-6 (el de «sin RUT»); el
// script de certificación usa la propia empresa como receptor salvo que se pase --receptor.
export const RECEPTOR_POR_DEFECTO: EntradaDocumento['receptor'] = {
  rut: '66666666-6',
  razonSocial: 'Receptor de pruebas de certificación',
  giro: 'Comercio',
  direccion: 'Av. Libertador Bernardo OHiggins 1000',
  comuna: 'Santiago',
  ciudad: 'Santiago',
};

// Nombres de documento del archivo → tipo SII (verificados con el set real del 2026-12-07; la «FACTURA EXENTA
// ELECTRONICA» es un alias de cortesía). Se compara sin tildes, en mayúsculas y con espacios simples.
const TIPOS_POR_NOMBRE: Record<string, TipoDte> = {
  'FACTURA ELECTRONICA': 33,
  'FACTURA NO AFECTA O EXENTA ELECTRONICA': 34,
  'FACTURA EXENTA ELECTRONICA': 34,
  'FACTURA DE COMPRA ELECTRONICA': 46,
  'NOTA DE DEBITO ELECTRONICA': 56,
  'NOTA DE CREDITO ELECTRONICA': 61,
};

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

/**
 * Motivo de la referencia → código de referencia (CodRef), verificado con el set real del 2026-12-07: «CORRIGE GIRO …»
 * (2), «DEVOLUCION DE MERCADERIA(S) …» y «MODIFICA MONTO» (3), «ANULA …» (1). Un motivo que no calce acá detiene la
 * lectura: un código de referencia equivocado se vería recién cuando el SII rechace el set.
 */
function codigoDeMotivo(razon: string): 1 | 2 | 3 | null {
  const r = norm(razon);
  if (/^ANULA/.test(r)) return 1;
  if (/MONTO|^DEVOLUCION/.test(r)) return 3;
  if (/^(CORRIGE|MODIFICA)/.test(r)) return 2;
  return null;
}

/** Texto del archivo a partir de sus bytes: UTF-8 si es válido, si no Latin-1 (el SII entrega ISO-8859-1). */
export function decodificarSet(bytes: Buffer): string {
  let texto: string;
  try {
    texto = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    texto = bytes.toString('latin1');
  }
  return texto.replace(/^\uFEFF/, '');
}

interface BloqueCaso {
  numero: string;
  lineas: string[];
}

interface ItemCrudo {
  nombre: string;
  /** Ausente en las notas cuya tabla trae solo el valor unitario: se hereda del ítem del documento referenciado. */
  cantidad?: number;
  precio?: number;
  descuento?: number;
  unidad?: string;
}

/** Columnas que declara el encabezado de una tabla de ítems. */
interface ColumnasItem {
  cantidad: boolean;
  unidad: boolean;
  precio: boolean;
  descuento: boolean;
}

// El XSD del SII limita UnmdItem a 4 caracteres.
const MAX_UNIDAD = 4;

interface CasoCrudo {
  numero: string;
  tipo: TipoDte;
  items: ItemCrudo[];
  descuentoGlobal?: number;
  referencia?: { tipoDoc: TipoDte; caso: string; razon: string; codigo: 1 | 2 | 3 };
}

const NUM = /^\d+(?:[.,]\d+)?%?$/;
const aNumero = (t: string) => Number(t.replace('%', '').replace(',', '.'));
// Columnas separadas por tabuladores o por dos o más espacios (algunas copias del archivo pierden los tabuladores).
const columnas = (linea: string) => linea.split(/\t+| {2,}/).map((c) => c.trim()).filter(Boolean);

/** Quita el rótulo inicial (`DOCUMENTO`, `RAZON REFERENCIA`…) y devuelve el resto de la línea, o null. */
function valorDe(linea: string, rotulo: RegExp): string | null {
  const m = rotulo.exec(linea);
  return m ? linea.slice(m[0].length).trim() : null;
}

function leerFila(numero: string, linea: string, cols: ColumnasItem): ItemCrudo {
  const fila = linea.trim();
  let tokens = columnas(linea);
  if (tokens.length < 2) tokens = fila.split(/\s+/);
  // Los números se leen desde la derecha: el nombre del ítem puede tener espacios y hasta números.
  const sacarNumeros = (max: number) => {
    const v: string[] = [];
    while (tokens.length > 1 && v.length < max && NUM.test(tokens[tokens.length - 1])) v.unshift(tokens.pop()!);
    return v;
  };
  let valores: string[];
  let unidad: string | undefined;
  if (cols.unidad) {
    // Orden de las columnas: nombre, cantidad, unidad (texto), valor unitario, descuento.
    const despues = sacarNumeros(Number(cols.precio) + Number(cols.descuento));
    const u = tokens.length > 1 ? tokens.pop()! : undefined;
    if (u === undefined || NUM.test(u)) throw new ErrorSet(`caso ${numero}: no se pudo leer la unidad de medida de la fila «${fila}»`);
    if (u.length > MAX_UNIDAD) throw new ErrorSet(`caso ${numero}: la unidad de medida «${u}» supera los ${MAX_UNIDAD} caracteres que admite el SII (UnmdItem)`);
    unidad = u;
    const antes = cols.cantidad ? sacarNumeros(1) : [];
    if (cols.cantidad && antes.length === 0) throw new ErrorSet(`caso ${numero}: la fila «${fila}» no trae cantidad`);
    valores = [...antes, ...despues];
  } else {
    valores = sacarNumeros(Number(cols.cantidad) + Number(cols.precio) + Number(cols.descuento));
  }
  const nombre = tokens.join(' ').trim();
  if (!nombre || valores.length === 0) throw new ErrorSet(`caso ${numero}: no se pudo leer la fila de ítem «${fila}»`);
  let descuento: number | undefined;
  if (cols.descuento && (valores[valores.length - 1].endsWith('%') || valores.length === 3)) descuento = aNumero(valores.pop()!);
  if (valores.some((v) => v.endsWith('%'))) throw new ErrorSet(`caso ${numero}: porcentaje inesperado en la fila «${fila}»`);
  if (valores.length > 2 || (!cols.cantidad && valores.length > 1)) throw new ErrorSet(`caso ${numero}: demasiadas columnas en la fila «${fila}»`);
  const item: ItemCrudo = { nombre };
  if (cols.cantidad) {
    item.cantidad = aNumero(valores[0]);
    if (valores.length === 2) item.precio = aNumero(valores[1]);
  } else {
    item.precio = aNumero(valores[0]);
  }
  if (unidad !== undefined) item.unidad = unidad;
  if (descuento !== undefined) item.descuento = descuento;
  return item;
}

/** Interpreta un bloque `CASO`. Devuelve null (con advertencia) si el documento no es de los que emitimos. */
function leerBloque(b: BloqueCaso, advertencias: string[]): CasoCrudo | null {
  const lineas = b.lineas.filter((l) => l.trim() !== '');
  const nombreDoc = lineas.map((l) => valorDe(l, /^DOCUMENTO\b\s*/i)).find((v) => v !== null);
  if (nombreDoc === undefined || nombreDoc === null) {
    advertencias.push(`caso ${b.numero}: no trae línea DOCUMENTO; se omite`);
    return null;
  }
  const tipo = TIPOS_POR_NOMBRE[norm(nombreDoc)];
  if (tipo === undefined) {
    advertencias.push(`caso ${b.numero}: documento «${nombreDoc}» no soportado (solo 33, 34, 46, 56 y 61); se omite`);
    return null;
  }

  const caso: CasoCrudo = { numero: b.numero, tipo, items: [] };
  let refTipo: string | undefined;
  let refCaso: string | undefined;
  let razon: string | undefined;
  let columnasItem: ColumnasItem | null = null;

  for (const linea of lineas) {
    const l = linea.trim();
    if (/^DOCUMENTO\b/i.test(l)) continue;
    const r = valorDe(l, /^RAZON REFERENCIA\b\s*/i);
    if (r !== null) {
      razon = r;
      columnasItem = null;
      continue;
    }
    const ref = valorDe(l, /^REFERENCIA\b\s*/i);
    if (ref !== null) {
      // El set real dice «CORRESPONDIENTE A CASO»; se acepta también «CORRESPONDE A CASO».
      const m = /^(.*?)\s*CORRESPOND(?:E|IENTE) A CASO\s+(\d+-\d+)/i.exec(ref);
      if (!m) throw new ErrorSet(`caso ${b.numero}: no se entiende la línea de referencia «${l}» (se espera «CORRESPONDIENTE A CASO <n>»)`);
      refTipo = columnas(m[1]).join(' ') || m[1].trim();
      refCaso = m[2];
      columnasItem = null;
      continue;
    }
    const dg = /^DESCUENTO GLOBAL\b.*?(\d+(?:[.,]\d+)?)\s*%/i.exec(l);
    if (dg) {
      caso.descuentoGlobal = aNumero(dg[1]);
      columnasItem = null;
      continue;
    }
    // Encabezado de la tabla de ítems: empieza con ITEM, nombra columnas y no termina en número (una fila como
    // «ITEM 2 AFECTO   627   4369» no es un encabezado). VALOR UNITARIO equivale a PRECIO UNITARIO.
    const h = norm(l);
    if (/^ITEM\b/.test(h) && /CANTIDAD|(PRECIO|VALOR) UNITARIO/.test(h) && !NUM.test(h.split(' ').pop()!)) {
      columnasItem = {
        cantidad: h.includes('CANTIDAD'),
        unidad: h.includes('UNIDAD'),
        precio: /(PRECIO|VALOR) UNITARIO/.test(h),
        descuento: h.includes('DESCUENTO'),
      };
      continue;
    }
    if (columnasItem) {
      // Una línea sin ningún número (p. ej. «LOS PRECIOS UNITARIOS … DEBEN SER LOS MISMOS DE LA FACTURA») no es una
      // fila: cierra la tabla. Una fila con números que no se pueda leer sigue siendo error.
      if (!/\d/.test(l)) {
        advertencias.push(`caso ${b.numero}: línea ignorada «${l}»`);
        columnasItem = null;
        continue;
      }
      caso.items.push(leerFila(b.numero, l, columnasItem));
      continue;
    }
    advertencias.push(`caso ${b.numero}: línea ignorada «${l}»`);
  }

  if (tipo === 56 || tipo === 61) {
    if (!refCaso || refTipo === undefined) throw new ErrorSet(`caso ${b.numero}: una nota necesita la línea REFERENCIA ... CORRESPONDE A CASO <n>`);
    if (!razon) throw new ErrorSet(`caso ${b.numero}: una nota necesita la línea RAZON REFERENCIA`);
    const tipoRef = TIPOS_POR_NOMBRE[norm(refTipo)];
    if (tipoRef === undefined) throw new ErrorSet(`caso ${b.numero}: tipo de documento referenciado desconocido «${refTipo}»`);
    const codigo = codigoDeMotivo(razon);
    if (codigo === null) throw new ErrorSet(`caso ${b.numero}: motivo de referencia desconocido «${razon}»: no se adivina el código de referencia`);
    caso.referencia = { tipoDoc: tipoRef, caso: refCaso, razon, codigo };
  } else if (refCaso || razon) {
    advertencias.push(`caso ${b.numero}: un documento de tipo ${tipo} no lleva referencia; se ignora`);
  }
  return caso;
}

/**
 * Lee el archivo del set. Solo emite casos de los tipos 33/34/46/56/61; cualquier otra sección (libros, guías de
 * despacho, exportación…) o caso de otro documento se salta y queda en `advertencias`; nunca lanza por eso. Un caso de
 * un tipo que sí emitimos pero ilegible sí lanza `ErrorSet` con el número del caso: un set incompleto subido al SII
 * se descubre tarde.
 */
export function leerSetConAdvertencias(texto: string, opciones: OpcionesSet = {}): { casos: CasoSet[]; advertencias: string[] } {
  const fecha = opciones.fechaEmision ?? fechaChile(new Date());
  const receptor = opciones.receptor ?? RECEPTOR_POR_DEFECTO;
  const advertencias: string[] = [];

  // 1. Cortar en secciones (`SET … - NUMERO DE ATENCION: n`) y bloques (`CASO n-m`).
  const bloques: BloqueCaso[] = [];
  let actual: BloqueCaso | null = null;
  let seccionIgnorada = false;
  for (const cruda of texto.split(/\r\n|\r|\n/)) {
    const linea = cruda.trim();
    if (/^[=_-]{3,}$/.test(linea)) continue;
    // Los encabezados se comparan sin tildes (el real trae «NUMERO DE ATENCIÓN» en el set de factura exenta). Una
    // línea que parece encabezado de set y no se entiende detiene la lectura: descartar un set en silencio dejaría
    // casos fuera sin que nadie se entere.
    const encabezado = norm(linea);
    if (/^SET\s/.test(encabezado) && encabezado.includes('NUMERO DE ATENCI')) {
      const sec = /^SET\s+(.+?)\s*-\s*NUMERO DE ATENCION\s*:?\s*(\d+)\s*$/.exec(encabezado);
      if (!sec) throw new ErrorSet(`no se entiende el encabezado de set «${linea}» (se espera «SET <nombre> - NUMERO DE ATENCION: <n>»)`);
      actual = null;
      // Los libros del archivo real (venta y compra) no traen casos con DOCUMENTO; se descartan enteros.
      seccionIgnorada = /LIBRO/.test(sec[1]);
      if (seccionIgnorada) advertencias.push(`sección «SET ${sec[1]}» (atención ${sec[2]}) ignorada: no es un set de documentos`);
      continue;
    }
    const caso = /^CASO\s+(\d+-\d+)\s*$/i.exec(linea);
    if (caso) {
      actual = seccionIgnorada ? null : { numero: caso[1], lineas: [] };
      if (actual) bloques.push(actual);
      continue;
    }
    actual?.lineas.push(linea);
  }

  // 2. Interpretar cada bloque.
  const crudos = new Map<string, CasoCrudo>();
  for (const b of bloques) {
    const c = leerBloque(b, advertencias);
    if (!c) continue;
    if (crudos.has(c.numero)) throw new ErrorSet(`el caso ${c.numero} aparece dos veces`);
    crudos.set(c.numero, c);
  }

  // 3. Armar las entradas. Una nota puede heredar ítems y precios del documento que referencia, que a su vez puede
  // ser otra nota: se resuelve de forma recursiva y con memoria.
  const hechos = new Map<string, CasoSet>();
  const enCurso = new Set<string>();
  const resolver = (numero: string): CasoSet => {
    const ya = hechos.get(numero);
    if (ya) return ya;
    if (enCurso.has(numero)) throw new ErrorSet(`caso ${numero}: las referencias entre casos forman un ciclo`);
    enCurso.add(numero);
    const c = crudos.get(numero)!;
    let base: CasoSet | undefined;
    if (c.referencia) {
      if (!crudos.has(c.referencia.caso)) throw new ErrorSet(`caso ${c.numero}: referencia al caso ${c.referencia.caso}, que no está en el set`);
      base = resolver(c.referencia.caso);
      if (base.tipo !== c.referencia.tipoDoc) {
        throw new ErrorSet(`caso ${c.numero}: la referencia dice documento tipo ${c.referencia.tipoDoc} pero el caso ${c.referencia.caso} es de tipo ${base.tipo}`);
      }
    }

    // Los ítems de una nota cuyo documento base es exento (34, o una nota que sale de una 34) quedan exentos, también
    // la línea de glosa de «corrige giro»: el SII rechaza una nota exenta con montos afectos.
    const baseExenta = base !== undefined && (base.tipo === 34 || (base.entrada.items.length > 0 && base.entrada.items.every((i) => i.exento)));

    let items: Item[];
    let descuentoGlobal: EntradaDocumento['descuentoGlobal'] = c.descuentoGlobal !== undefined ? { tipo: 'porcentaje', valor: c.descuentoGlobal } : undefined;
    if (c.items.length === 0) {
      if (c.referencia?.codigo === 1 && base) {
        // Anular = repetir los montos completos del documento anulado (con su exención y unidad).
        items = base.entrada.items.map((i) => ({ ...i }));
        descuentoGlobal = base.entrada.descuentoGlobal ? { ...base.entrada.descuentoGlobal } : undefined;
      } else if (c.referencia?.codigo === 2) {
        // Corrección solo de texto: una línea con la glosa y sin montos. Con precio 0, armarDte la escribe solo con
        // NmbItem y MontoItem 0 (sin QtyItem ni IndExe): así la pide el SII (reparo de los sets del 2026-12-07).
        const glosa: Item = { nombre: c.referencia.razon, cantidad: 1, precioUnitario: 0 };
        if (baseExenta) glosa.exento = true;
        items = [glosa];
      } else {
        throw new ErrorSet(`caso ${c.numero}: no trae ítems`);
      }
    } else {
      items = c.items.map((fila) => {
        // Una nota puede traer solo la cantidad (devolución) o solo el valor unitario (modifica monto): lo que falta
        // se toma del ítem de igual nombre del documento referenciado (verificado con el set real del 2026-12-07).
        const original = base?.entrada.items.find((i) => norm(i.nombre) === norm(fila.nombre));
        const heredar = (que: string): Item => {
          if (!original) {
            throw new ErrorSet(
              base
                ? `caso ${c.numero}: el ítem «${fila.nombre}» no trae ${que} y no existe en el caso ${base.numero} del que heredarlo`
                : `caso ${c.numero}: el ítem «${fila.nombre}» no trae ${que}`,
            );
          }
          return original;
        };
        let precio = fila.precio;
        let descuento = fila.descuento;
        if (precio === undefined) {
          const o = heredar('precio');
          precio = o.precioUnitario;
          descuento ??= o.descuentoPorcentaje;
        }
        const cantidad = fila.cantidad ?? heredar('cantidad').cantidad;
        const item: Item = { nombre: fila.nombre, cantidad, precioUnitario: precio };
        const unidad = fila.unidad ?? original?.unidad;
        if (unidad !== undefined) item.unidad = unidad;
        if (c.tipo === 34 || /\bEXENTO$/.test(norm(fila.nombre)) || baseExenta || original?.exento) item.exento = true;
        if (descuento !== undefined) item.descuentoPorcentaje = descuento;
        return item;
      });
    }

    const referencias: Referencia[] = [{ tipoDoc: 'SET', folio: '0', fecha, razon: `CASO ${c.numero}` }];
    if (c.referencia) {
      // El folio real del documento referenciado lo pone emitirLote al reservar los folios.
      referencias.push({ tipoDoc: c.referencia.tipoDoc, folio: '0', fecha, codigo: c.referencia.codigo, razon: c.referencia.razon });
    }
    const entrada: EntradaDocumento = { tipo: c.tipo, fechaEmision: fecha, receptor: { ...receptor }, items, referencias };
    if (descuentoGlobal) entrada.descuentoGlobal = descuentoGlobal;
    // Una nota sobre una factura de compra (46), o sobre otra nota de ella, retiene el IVA como la 46.
    if ((c.tipo === 56 || c.tipo === 61) && base && (base.tipo === 46 || base.entrada.retencionIvaTotal === true)) entrada.retencionIvaTotal = true;
    const hecho: CasoSet = { numero: c.numero, tipo: c.tipo, entrada };
    if (c.referencia) hecho.referenciaCaso = c.referencia.caso;
    enCurso.delete(numero);
    hechos.set(numero, hecho);
    return hecho;
  };

  const casos = [...crudos.keys()].map(resolver);
  return { casos, advertencias };
}

export function leerSet(texto: string, opciones: OpcionesSet = {}): CasoSet[] {
  return leerSetConAdvertencias(texto, opciones).casos;
}

/** Número de atención del caso (`4223190-3` → `4223190`): los casos de un mismo set comparten el prefijo. */
export const atencionDe = (numeroCaso: string) => numeroCaso.split('-')[0];
