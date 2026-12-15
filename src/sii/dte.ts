import type { EmpresaEmisora } from '../db';
import { ErrorEntrada } from '../emision/errores';
import { calcularTotales, retieneIvaTotal, totalCeroAdmitido, type Descuento, type Item, type OpcionesTotales, type TipoDte } from '../emision/montos';
import type { CafLeido } from './caf';
import type { Certificado } from './certificado';
import { esRepresentableEnIso88591 } from './codificacion';
import { firmarReferencia } from './firma';
import { generarTed } from './ted';
import { el, elLn, fechaHoraChile, numero, unirLineas } from './xml';

export type { TipoDte };

export interface Referencia {
  /** Tipo del documento referenciado (33, 34, 61…) o 'SET' para el set de pruebas de certificación. */
  tipoDoc: number | 'SET';
  folio: string;
  fecha: string; // AAAA-MM-DD
  /** Obligatorio en notas (56/61): 1 anula, 2 corrige texto, 3 corrige montos. */
  codigo?: 1 | 2 | 3;
  razon: string;
}

export interface EntradaDocumento {
  tipo: TipoDte;
  fechaEmision: string; // AAAA-MM-DD
  receptor: {
    rut: string;
    razonSocial: string;
    // Obligatorios en 33/46/56/61 (lo exige validarEntrada); opcionales en la 34.
    giro?: string;
    direccion?: string;
    comuna?: string;
    ciudad?: string;
    correoContacto?: string;
  };
  items: Item[];
  descuentoGlobal?: Descuento;
  referencias?: Referencia[];
  /** 1 contado, 2 crédito. */
  formaPago?: 1 | 2;
  /**
   * Solo notas (56/61): corrige una factura de compra (46) a través de otra nota y retiene el IVA como ella. Si la nota
   * referencia la 46 directamente no hace falta (se deduce de la referencia). Ver `retieneIvaTotal`.
   */
  retencionIvaTotal?: boolean;
}

// Largos máximos según el XSD del SII (DTE_v10.xsd / SiiTypes_v10.xsd).
const MAX = { razonSocial: 100, giro: 80, direccion: 70, comuna: 20, ciudad: 20, correo: 80, nombreItem: 80, descItem: 1000, unidadItem: 4, razonRef: 90, folioRef: 18 };

function texto(valor: string, campo: string, max: number): string {
  const v = valor.trim();
  if (!v) throw new ErrorEntrada(`${campo} es obligatorio`, campo);
  if (!esRepresentableEnIso88591(v)) {
    throw new ErrorEntrada(`carácter no permitido en ${campo}: el SII solo acepta ISO-8859-1 (sin emojis ni comillas tipográficas)`, campo);
  }
  // Controles: un salto de línea en una glosa rompe el timbre y la impresión.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(v)) throw new ErrorEntrada(`carácter de control no permitido en ${campo}`, campo);
  if (v.length > max) throw new ErrorEntrada(`${campo} supera los ${max} caracteres que admite el SII`, campo);
  return v;
}
const textoOpcional = (v: string | undefined, campo: string, max: number) => (v?.trim() ? texto(v, campo, max) : undefined);

const NOTAS = new Set<number>([56, 61]);

/**
 * Arma el <DTE> completo (documento + timbre) y lo firma. Devuelve el XML SIN
 * declaración XML, listo para meterse en un EnvioDTE.
 *
 * El elemento raíz declara xmlns y xmlns:xsi igual que el EnvioDTE que lo
 * contendrá: el digest del <Documento> se calcula con C14N inclusivo, que incluye
 * los namespaces en alcance, y debe dar lo mismo suelto y dentro del sobre. Es la misma raíz que usa @devlas/dte-sii (que
 * el SII acepta) y no debe perder ninguno de los dos. La <Reference> lleva solo el transform enveloped-signature, como allí.
 */
export function armarDte(
  entrada: EntradaDocumento,
  empresa: EmpresaEmisora,
  folio: number,
  caf: CafLeido,
  cert: Certificado,
  ahora: Date,
  opciones: OpcionesTotales = {},
): string {
  const { tipo, receptor } = entrada;
  if (NOTAS.has(tipo)) {
    // La referencia al set de pruebas (`SET`) no es un documento: una nota necesita al menos una real.
    if (!entrada.referencias?.some((r) => r.tipoDoc !== 'SET')) throw new ErrorEntrada('las notas de débito y crédito deben referenciar el documento original', 'referencias');
    entrada.referencias.forEach((r, i) => {
      if (r.tipoDoc !== 'SET' && !r.codigo) throw new ErrorEntrada('la referencia de una nota necesita código (1 anula, 2 corrige texto, 3 corrige montos)', `referencias[${i}].codigo`);
    });
  }
  if (caf.tipo !== tipo) throw new ErrorEntrada(`el CAF es del tipo ${caf.tipo} y el documento es ${tipo}`, 'tipo');
  if (folio < caf.desde || folio > caf.hasta) throw new ErrorEntrada('el folio está fuera del rango del CAF', 'folio');

  const totales = calcularTotales(tipo, entrada.items, entrada.descuentoGlobal, {
    permitirTotalCero: totalCeroAdmitido(tipo, entrada.referencias, opciones),
    retencionIvaTotal: retieneIvaTotal(tipo, entrada.referencias, entrada.retencionIvaTotal),
  });
  const retieneIva = totales.retenciones.length > 0;

  const rznSoc = texto(receptor.razonSocial, 'receptor.razonSocial', MAX.razonSocial);
  const nombres = entrada.items.map((it, i) => texto(it.nombre, `items[${i}].nombre`, MAX.nombreItem));
  const descripciones = entrada.items.map((it, i) => textoOpcional(it.descripcion, `items[${i}].descripcion`, MAX.descItem));

  // UnmdItem: el XSD lo limita a 4 caracteres; si es más largo se rechaza con su campo (recortarlo cambiaría el sentido).
  const unidades = entrada.items.map((it, i) => textoOpcional(it.unidad, `items[${i}].unidad`, MAX.unidadItem));

  const detalle = entrada.items.map((it, i) => {
    const linea = totales.lineas[i];
    // Línea sin precio (nota que solo corrige texto, o la que la anula copiándola): solo la glosa y MontoItem 0.
    // El XSD exige PrcItem ≥ 0,000001 y, con QtyItem sin PrcItem, el SII rechaza la nota con «Los Valores de la
    // Linea 1 del Detalle No Cuadran» (sets de prueba rechazados por el SII); tampoco lleva IndExe ni unidad.
    if (it.precioUnitario === 0) {
      return el('Detalle', [el('NroLinDet', i + 1), el('NmbItem', nombres[i]), el('DscItem', descripciones[i]), el('MontoItem', linea.montoItem)]);
    }
    return el('Detalle', [
      el('NroLinDet', i + 1),
      it.exento ? el('IndExe', 1) : undefined,
      el('NmbItem', nombres[i]),
      el('DscItem', descripciones[i]),
      el('QtyItem', numero(it.cantidad)),
      // Orden del XSD: … QtyItem, Subcantidad, FchElabor, FchVencim, UnmdItem, PrcItem …
      el('UnmdItem', unidades[i]),
      el('PrcItem', numero(it.precioUnitario)),
      it.descuentoPorcentaje ? el('DescuentoPct', numero(it.descuentoPorcentaje)) : undefined,
      linea.descuentoMonto ? el('DescuentoMonto', linea.descuentoMonto) : undefined,
      retieneIva && !it.exento ? el('CodImpAdic', totales.retenciones[0].tipo) : undefined,
      el('MontoItem', linea.montoItem),
    ]);
  });

  const descuentoGlobal = entrada.descuentoGlobal
    ? el('DscRcgGlobal', [
        el('NroLinDR', 1),
        el('TpoMov', 'D'),
        el('TpoValor', entrada.descuentoGlobal.tipo === 'porcentaje' ? '%' : '$'),
        el('ValorDR', numero(entrada.descuentoGlobal.valor)),
      ])
    : undefined;

  const referencias = (entrada.referencias ?? []).map((r, i) =>
    el('Referencia', [
      el('NroLinRef', i + 1),
      el('TpoDocRef', String(r.tipoDoc)),
      el('FolioRef', texto(r.folio, `referencias[${i}].folio`, MAX.folioRef)),
      el('FchRef', r.fecha),
      el('CodRef', r.codigo),
      el('RazonRef', texto(r.razon, `referencias[${i}].razon`, MAX.razonRef)),
    ]),
  );

  const hayNeto = totales.montoNeto > 0;
  const totalesXml = el('Totales', [
    hayNeto ? el('MntNeto', totales.montoNeto) : undefined,
    totales.montoExento > 0 ? el('MntExe', totales.montoExento) : undefined,
    hayNeto ? el('TasaIVA', totales.tasaIva) : undefined,
    hayNeto ? el('IVA', totales.iva) : undefined,
    ...totales.retenciones.map((r) => el('ImptoReten', [el('TipoImp', r.tipo), el('TasaImp', r.tasa), el('MontoImp', r.monto)])),
    el('MntTotal', totales.montoTotal),
  ]);

  const rutReceptor = receptor.rut;
  const ted = generarTed(
    {
      rutEmisor: empresa.rut,
      tipo,
      folio,
      fechaEmision: entrada.fechaEmision,
      rutReceptor,
      razonSocialReceptor: rznSoc,
      montoTotal: totales.montoTotal,
      primerItem: nombres[0],
      timbradoEl: ahora,
    },
    caf,
  );

  const encabezado = elLn('Encabezado', [
    el('IdDoc', [el('TipoDTE', tipo), el('Folio', folio), el('FchEmis', entrada.fechaEmision), el('FmaPago', entrada.formaPago)]),
    el('Emisor', [
      el('RUTEmisor', empresa.rut),
      el('RznSoc', texto(empresa.razonSocial, 'empresa.razonSocial', MAX.razonSocial)),
      el('GiroEmis', texto(empresa.giro, 'empresa.giro', MAX.giro)),
      ...empresa.acteco.map((a) => el('Acteco', a)),
      el('DirOrigen', texto(empresa.direccion, 'empresa.direccion', MAX.direccion)),
      el('CmnaOrigen', texto(empresa.comuna, 'empresa.comuna', MAX.comuna)),
      el('CiudadOrigen', texto(empresa.ciudad, 'empresa.ciudad', MAX.ciudad)),
    ]),
    el('Receptor', [
      el('RUTRecep', rutReceptor),
      el('RznSocRecep', rznSoc),
      el('GiroRecep', textoOpcional(receptor.giro, 'receptor.giro', MAX.giro)),
      el('CorreoRecep', textoOpcional(receptor.correoContacto, 'receptor.correoContacto', MAX.correo)),
      el('DirRecep', textoOpcional(receptor.direccion, 'receptor.direccion', MAX.direccion)),
      el('CmnaRecep', textoOpcional(receptor.comuna, 'receptor.comuna', MAX.comuna)),
      el('CiudadRecep', textoOpcional(receptor.ciudad, 'receptor.ciudad', MAX.ciudad)),
    ]),
    totalesXml,
  ]);

  const id = `T${tipo}F${folio}`;
  // Saltos de línea entre los hijos de Documento (el SII rechaza líneas de 4090+): se ponen ANTES de firmar. El <TED>
  // queda en una sola línea y sin tocar: su firma cubre el <DD> byte a byte.
  const documento = `<Documento ID="${id}">\n${unirLineas([encabezado, ...detalle, descuentoGlobal, ...referencias, ted, el('TmstFirma', fechaHoraChile(ahora))])}\n</Documento>`;
  const dte = `<DTE xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="1.0">\n${documento}\n</DTE>`;
  return firmarReferencia(dte, id, cert, { transformacion: 'enveloped' });
}
