import { esRepresentableEnIso88591 } from '../sii/codificacion';
import type { EntradaDocumento } from '../sii/dte';
import { rutValido } from '../rut';
import { ErrorEntrada } from './errores';
import { calcularTotales, retieneIvaTotal, totalCeroAdmitido, type OpcionesTotales } from './montos';

/** Un documento no puede llevar una fecha de emisión de hace más de estos días (regla de validación previa). */
export const MAX_DIAS_ATRAS = 60;

/** La fecha de hoy en Chile (AAAA-MM-DD): el día tributario no cambia a medianoche UTC. */
export function fechaChile(ahora: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ahora);
}

export interface ErrorCampo {
  campo: string;
  mensaje: string;
}

// Tipos donde el SII exige giro, dirección y comuna del receptor.
const EXIGEN_DATOS_RECEPTOR = new Set([33, 46, 56, 61]);
const MAX = { razonSocial: 100, giro: 40, direccion: 70, comuna: 20, ciudad: 20, correo: 80, nombreItem: 80, descItem: 1000, unidadItem: 4, razonRef: 90, folioRef: 18 };

function fechaValida(f: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) return false;
  const d = new Date(`${f}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === f;
}

/**
 * Reglas de negocio de una solicitud de emisión (la forma ya la validó el esquema
 * de la ruta). Devuelve TODOS los problemas encontrados, no solo el primero, para
 * que quien llama corrija de una vez.
 */
export function validarEntrada(e: EntradaDocumento, ahora: Date, opciones: OpcionesTotales = {}): ErrorCampo[] {
  const errores: ErrorCampo[] = [];
  const err = (campo: string, mensaje: string) => errores.push({ campo, mensaje });

  const texto = (valor: string | undefined, campo: string, max: number, obligatorio: boolean) => {
    const v = valor?.trim() ?? '';
    if (!v) {
      if (obligatorio) err(campo, 'es obligatorio');
      return;
    }
    if (!esRepresentableEnIso88591(v)) err(campo, 'tiene caracteres que el SII no acepta (solo ISO-8859-1: sin emojis ni comillas tipográficas)');
    // eslint-disable-next-line no-control-regex
    else if (/[\u0000-\u001f\u007f-\u009f]/.test(v)) err(campo, 'tiene caracteres de control');
    else if (v.length > max) err(campo, `supera los ${max} caracteres que admite el SII`);
  };

  if (!fechaValida(e.fechaEmision)) err('fechaEmision', 'debe ser una fecha válida AAAA-MM-DD');
  else {
    // Se compara como texto AAAA-MM-DD (orden cronológico) contra el día de hoy en Chile.
    const hoy = fechaChile(ahora);
    const limite = new Date(new Date(`${hoy}T00:00:00Z`).getTime() - MAX_DIAS_ATRAS * 86_400_000).toISOString().slice(0, 10);
    if (e.fechaEmision > hoy) err('fechaEmision', `no puede ser futura (hoy en Chile es ${hoy})`);
    else if (e.fechaEmision < limite) err('fechaEmision', `no puede ser de más de ${MAX_DIAS_ATRAS} días atrás (la más antigua admitida hoy es ${limite})`);
  }

  // Una factura afecta sin ningún ítem afecto es en realidad una exenta (34): el SII la rechazaría.
  if (e.tipo === 33 && e.items.length > 0 && e.items.every((i) => i.exento === true)) {
    err('items', 'una factura afecta (33) necesita al menos un ítem afecto; si todo es exento corresponde la factura exenta (34)');
  }

  if (!rutValido(e.receptor.rut)) err('receptor.rut', 'RUT inválido (dígito verificador incorrecto)');
  texto(e.receptor.razonSocial, 'receptor.razonSocial', MAX.razonSocial, true);
  const exige = EXIGEN_DATOS_RECEPTOR.has(e.tipo);
  texto(e.receptor.giro, 'receptor.giro', MAX.giro, exige);
  texto(e.receptor.direccion, 'receptor.direccion', MAX.direccion, exige);
  texto(e.receptor.comuna, 'receptor.comuna', MAX.comuna, exige);
  texto(e.receptor.ciudad, 'receptor.ciudad', MAX.ciudad, false);
  texto(e.receptor.correoContacto, 'receptor.correoContacto', MAX.correo, false);
  if (e.receptor.correoContacto && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.receptor.correoContacto.trim())) {
    err('receptor.correoContacto', 'correo inválido');
  }

  e.items.forEach((it, i) => {
    texto(it.nombre, `items[${i}].nombre`, MAX.nombreItem, true);
    texto(it.descripcion, `items[${i}].descripcion`, MAX.descItem, false);
    texto(it.unidad, `items[${i}].unidad`, MAX.unidadItem, false);
  });

  if (e.tipo === 56 || e.tipo === 61) {
    // La referencia al set de pruebas (`SET`) no es un documento: no basta para una nota.
    if (!e.referencias?.some((r) => r.tipoDoc !== 'SET')) err('referencias', 'las notas de débito y crédito deben referenciar el documento original');
  }
  e.referencias?.forEach((r, i) => {
    if (!fechaValida(r.fecha)) err(`referencias[${i}].fecha`, 'debe ser una fecha válida AAAA-MM-DD');
    texto(r.folio, `referencias[${i}].folio`, MAX.folioRef, true);
    texto(r.razon, `referencias[${i}].razon`, MAX.razonRef, true);
    if ((e.tipo === 56 || e.tipo === 61) && r.tipoDoc !== 'SET' && !r.codigo) err(`referencias[${i}].codigo`, 'las notas necesitan código (1 anula, 2 corrige texto, 3 corrige montos)');
  });

  if (e.retencionIvaTotal !== undefined && e.tipo !== 56 && e.tipo !== 61) {
    err('retencionIvaTotal', 'solo se usa en notas (56/61) que corrigen una factura de compra; la 46 siempre retiene');
  }

  // Los montos los calcula la API; si algo del detalle es inválido, se informa con su campo.
  try {
    calcularTotales(e.tipo, e.items, e.descuentoGlobal, {
      permitirTotalCero: totalCeroAdmitido(e.tipo, e.referencias, opciones),
      retencionIvaTotal: retieneIvaTotal(e.tipo, e.referencias, e.retencionIvaTotal),
    });
  } catch (x) {
    if (x instanceof ErrorEntrada) err(x.campo ?? 'items', x.message);
    else throw x;
  }
  return errores;
}
