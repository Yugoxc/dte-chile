import { deflateSync, inflateSync } from 'node:zlib';
import bwipjs from 'bwip-js/node';
import PDFDocument from 'pdfkit';
import type { EmpresaEmisora } from '../db';
import { DECLARACION_LEY_19983 } from '../recepcion/respuestas';
import { parsearXml } from '../sii/soap';

// Formato de impresión: «Muestras impresas» del SII (sii.cl/factura_electronica/formato_impresion.pdf):
// timbre PDF417 de 2x5 cm mínimo (acá 5x2,5 cm) a ≥2 cm del borde izquierdo, bajo él «Timbre Electrónico SII»,
// «Res. N de AAAA» y «Verifique documento: www.sii.cl», todo en letra de 6 pt o más; recuadro con RUT, tipo y
// folio arriba a la derecha, en rojo. Los datos del DTE van como texto (no como imagen).
// VERIFICAR: la aceptación final del formato (tamaños, leyendas, lectura del PDF417) la da el SII al subir
// la muestra impresa en la etapa de certificación; acá solo se siguen las reglas publicadas.
const NOMBRE_TIPO: Record<number, string> = {
  33: 'FACTURA ELECTRÓNICA',
  34: 'FACTURA NO AFECTA O EXENTA ELECTRÓNICA',
  46: 'FACTURA DE COMPRA ELECTRÓNICA',
  56: 'NOTA DE DÉBITO ELECTRÓNICA',
  61: 'NOTA DE CRÉDITO ELECTRÓNICA',
};
const CM = 28.3465;
const ROJO = '#cc0000';

type Nodo = Record<string, unknown>;
const lista = (v: unknown): Nodo[] => (v === undefined ? [] : Array.isArray(v) ? (v as Nodo[]) : [v as Nodo]);
const txt = (v: unknown): string => (v === undefined || v === null ? '' : String(v));
const clp = (n: unknown) => '$ ' + Number(n).toLocaleString('es-CL');
const rutBonito = (rut: string) => {
  const [num, dv] = rut.split('-');
  return `${num.replace(/\B(?=(\d{3})+(?!\d))/g, '.')}-${dv}`;
};

/** El timbre tal cual viene en el XML: es lo que se codifica en el PDF417 (cualquier cambio lo invalida). */
export function extraerTed(xml: string): string {
  const m = /<TED[\s>][\s\S]*?<\/TED>/.exec(xml);
  if (!m) throw new Error('el XML no trae timbre electrónico (TED)');
  return m[0];
}

/** Imagen PNG del PDF417 con el TED en ISO-8859-1 (los bytes que firmó el CAF), corrección de errores nivel 5. */
export async function imagenTimbre(ted: string): Promise<Buffer> {
  // binarytext: cada carácter del texto es un byte (el TED es ISO-8859-1, no UTF-8).
  const opciones: Record<string, unknown> = {
    bcid: 'pdf417',
    text: ted,
    binarytext: true,
    eclevel: 5,
    columns: 12,
    scale: 3,
    rowheight: 3,
    padding: 4,
    backgroundcolor: 'FFFFFF',
  };
  return pngEnGrises((await bwipjs.toBuffer(opciones as never)) as Buffer);
}

const TABLA_CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const x of b) c = TABLA_CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function trozo(tipo: string, datos: Buffer): Buffer {
  const largo = Buffer.alloc(4);
  largo.writeUInt32BE(datos.length);
  const cuerpo = Buffer.concat([Buffer.from(tipo, 'latin1'), datos]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(cuerpo));
  return Buffer.concat([largo, cuerpo, crc]);
}

/**
 * bwip-js entrega un PNG RGBA y pdfkit guarda el alfa como /SMask aparte. El timbre va en escala de grises de 8 bits,
 * sin alfa, compuesto sobre blanco, para que el PDF sea más simple (sin /SMask). No se ha comprobado que el SII
 * rechace el alfa: un 500 del validador de muestras que se atribuyó a eso venía de subir los archivos con la
 * extensión del navegador, no del PDF. Solo admite lo que produce bwip-js: RGBA de 8 bits sin entrelazar.
 */
export function pngEnGrises(png: Buffer): Buffer {
  const ancho = png.readUInt32BE(16);
  const alto = png.readUInt32BE(20);
  if (png[24] !== 8 || png[25] !== 6 || png[28] !== 0) throw new Error('el timbre no es un PNG RGBA de 8 bits sin entrelazar');
  const idat: Buffer[] = [];
  for (let i = 8; i < png.length; ) {
    const largo = png.readUInt32BE(i);
    if (png.toString('latin1', i + 4, i + 8) === 'IDAT') idat.push(png.subarray(i + 8, i + 8 + largo));
    i += 12 + largo;
  }
  const crudo = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const linea = ancho * bpp;
  const prev = Buffer.alloc(linea);
  const actual = Buffer.alloc(linea);
  const salida = Buffer.alloc(alto * (ancho + 1));
  for (let y = 0; y < alto; y++) {
    const filtro = crudo[y * (linea + 1)];
    const fila = crudo.subarray(y * (linea + 1) + 1, (y + 1) * (linea + 1));
    for (let x = 0; x < linea; x++) {
      const a = x >= bpp ? actual[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = fila[x];
      if (filtro === 1) v += a;
      else if (filtro === 2) v += b;
      else if (filtro === 3) v += (a + b) >> 1;
      else if (filtro === 4) {
        const pr = a + b - c;
        const pa = Math.abs(pr - a), pb = Math.abs(pr - b), pc = Math.abs(pr - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filtro !== 0) throw new Error(`filtro PNG desconocido: ${filtro}`);
      actual[x] = v & 0xff;
    }
    salida[y * (ancho + 1)] = 0;
    for (let x = 0; x < ancho; x++) {
      const [r, g, bl, al] = [actual[x * 4], actual[x * 4 + 1], actual[x * 4 + 2], actual[x * 4 + 3]];
      const gris = Math.round(0.299 * r + 0.587 * g + 0.114 * bl);
      salida[y * (ancho + 1) + 1 + x] = Math.round((gris * al + 255 * (255 - al)) / 255);
    }
    actual.copy(prev);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(ancho, 0);
  ihdr.writeUInt32BE(alto, 4);
  ihdr[8] = 8; // profundidad
  ihdr[9] = 0; // escala de grises
  return Buffer.concat([png.subarray(0, 8), trozo('IHDR', ihdr), trozo('IDAT', deflateSync(salida)), trozo('IEND', Buffer.alloc(0))]);
}

export interface OpcionesPdf {
  /** Copia cedible (con acuse de recibo). Solo existe en 33, 34 y 46: en 56 y 61 se ignora. */
  cedible?: boolean;
}

/** La Ley 19.983 hace cedible solo a las facturas (afecta, exenta y de compra); notas de débito y crédito no se ceden. */
const TIPOS_CON_CEDIBLE = new Set([33, 34, 46]);

interface Leido {
  doc: Nodo;
  idDoc: Nodo;
  emisor: Nodo;
  receptor: Nodo;
  totales: Nodo;
  tipo: number;
  folio: string;
  png: Buffer;
}

/** Lee el XML (DTE suelto o EnvioDTE) y deja listo lo que necesita la página: datos, timbre y su imagen. */
async function leerDocumento(xml: string): Promise<Leido> {
  const arbol = parsearXml(xml);
  const buscar = (n: unknown): Nodo | undefined => {
    if (!n || typeof n !== 'object') return undefined;
    const o = n as Nodo;
    if (o.Documento) return lista(o.Documento)[0];
    for (const v of Object.values(o)) {
      const r = buscar(v);
      if (r) return r;
    }
    return undefined;
  };
  const doc = buscar(arbol);
  if (!doc) throw new Error('el XML no trae un Documento');
  const enc = doc.Encabezado as Nodo;
  const idDoc = enc.IdDoc as Nodo;
  const emisor = enc.Emisor as Nodo;
  const receptor = enc.Receptor as Nodo;
  const totales = enc.Totales as Nodo;
  const tipo = Number(idDoc.TipoDTE);
  const folio = txt(idDoc.Folio);
  const png = await imagenTimbre(extraerTed(xml));
  return { doc, idDoc, emisor, receptor, totales, tipo, folio, png };
}

function abrirPdf(titulo: string, autor: string) {
  const pdf = new PDFDocument({ size: 'LETTER', margin: 1.5 * CM, info: { Title: titulo, Author: autor } });
  const trozos: Buffer[] = [];
  pdf.on('data', (c: Buffer) => trozos.push(c));
  const terminado = new Promise<Buffer>((ok, fallo) => {
    pdf.on('end', () => ok(Buffer.concat(trozos)));
    pdf.on('error', fallo);
  });
  return { pdf, terminado };
}

/** Representación impresa de un DTE. Recibe el XML firmado (el DTE suelto o el EnvioDTE completo, ya en texto). */
export async function generarPdf(xml: string, empresa: EmpresaEmisora, opciones: OpcionesPdf = {}): Promise<Buffer> {
  const leido = await leerDocumento(xml);
  const { pdf, terminado } = abrirPdf(`${NOMBRE_TIPO[leido.tipo] ?? 'DTE'} N° ${leido.folio}`, txt(leido.emisor.RznSoc));
  dibujarPagina(pdf, leido, empresa, Boolean(opciones.cedible) && TIPOS_CON_CEDIBLE.has(leido.tipo));
  pdf.end();
  return terminado;
}

/**
 * Muestras impresas para la certificación: un solo PDF con, por documento, la copia tributaria y, en los tipos
 * que se pueden ceder (33, 34 y 46), la copia cedible a continuación. El SII pide ambas copias de cada tipo.
 */
export async function generarMuestras(xmls: string[], empresa: EmpresaEmisora): Promise<Buffer> {
  if (xmls.length === 0) throw new Error('se necesita al menos un documento para las muestras');
  const leidos: Leido[] = [];
  for (const xml of xmls) leidos.push(await leerDocumento(xml));
  const { pdf, terminado } = abrirPdf('Muestras impresas', txt(leidos[0].emisor.RznSoc));
  let primera = true;
  for (const leido of leidos) {
    const copias = TIPOS_CON_CEDIBLE.has(leido.tipo) ? [false, true] : [false];
    for (const cedible of copias) {
      if (!primera) pdf.addPage();
      primera = false;
      dibujarPagina(pdf, leido, empresa, cedible);
    }
  }
  pdf.end();
  return terminado;
}

/** Dibuja un DTE en la página actual del PDF; con `cedible` agrega el acuse de recibo y la leyenda CEDIBLE. */
function dibujarPagina(pdf: PDFKit.PDFDocument, leido: Leido, empresa: EmpresaEmisora, cedible: boolean): void {
  const { doc, idDoc, emisor, receptor, totales, tipo, folio, png } = leido;

  const izq = 1.5 * CM;
  const ancho = pdf.page.width - 3 * CM;
  // Recuadro rojo con RUT, tipo y folio (≥1,5x5,5 cm, máx. 4x8 cm).
  const caja = { x: pdf.page.width - 1.5 * CM - 7.5 * CM, y: 1.5 * CM, w: 7.5 * CM, h: 3 * CM };
  pdf.lineWidth(1.5).strokeColor(ROJO).rect(caja.x, caja.y, caja.w, caja.h).stroke();
  pdf.fillColor(ROJO).font('Helvetica-Bold').fontSize(11);
  pdf.text(`R.U.T.: ${rutBonito(txt(emisor.RUTEmisor))}`, caja.x, caja.y + 0.35 * CM, { width: caja.w, align: 'center' });
  pdf.text(NOMBRE_TIPO[tipo] ?? `DOCUMENTO ${tipo}`, caja.x + 4, caja.y + 1.0 * CM, { width: caja.w - 8, align: 'center' });
  pdf.text(`N° ${folio}`, caja.x, caja.y + 2.3 * CM, { width: caja.w, align: 'center' });
  pdf.font('Helvetica').fontSize(8).fillColor('#000').text(`S.I.I. - ${txt(emisor.CiudadOrigen || empresa.ciudad).toUpperCase()}`, caja.x, caja.y + caja.h + 4, { width: caja.w, align: 'center' });

  // Emisor
  pdf.fillColor('#000').font('Helvetica-Bold').fontSize(12).text(txt(emisor.RznSoc), izq, 1.5 * CM, { width: caja.x - izq - 10 });
  pdf.font('Helvetica').fontSize(8.5);
  pdf.text(`Giro: ${txt(emisor.GiroEmis)}`, { width: caja.x - izq - 10 });
  pdf.text(`${txt(emisor.DirOrigen)}, ${txt(emisor.CmnaOrigen)}, ${txt(emisor.CiudadOrigen)}`, { width: caja.x - izq - 10 });

  // Receptor
  let y = 5.3 * CM;
  pdf.lineWidth(0.5).strokeColor('#555').rect(izq, y, ancho, 2.6 * CM).stroke();
  const filas: [string, string][] = [
    ['Fecha de emisión', txt(idDoc.FchEmis)],
    ['Señor(es)', txt(receptor.RznSocRecep)],
    ['R.U.T.', rutBonito(txt(receptor.RUTRecep))],
    ['Giro', txt(receptor.GiroRecep)],
    ['Dirección', [receptor.DirRecep, receptor.CmnaRecep, receptor.CiudadRecep].map(txt).filter(Boolean).join(', ')],
  ];
  let fy = y + 6;
  for (const [k, v] of filas) {
    pdf.font('Helvetica-Bold').fontSize(8.5).text(`${k}:`, izq + 6, fy, { width: 90 });
    pdf.font('Helvetica').text(v, izq + 100, fy, { width: ancho - 106 });
    fy += 0.47 * CM;
  }

  // Referencias (notas de crédito y débito)
  y += 2.8 * CM;
  const refs = lista(doc.Referencia);
  if (refs.length) {
    pdf.font('Helvetica-Bold').fontSize(8.5).text('Referencias', izq, y);
    y += 12;
    for (const r of refs) {
      pdf.font('Helvetica').fontSize(8).text(`Doc. ${txt(r.TpoDocRef)} N° ${txt(r.FolioRef)} del ${txt(r.FchRef)}${r.CodRef ? ` (código ${txt(r.CodRef)})` : ''}: ${txt(r.RazonRef)}`, izq, y, { width: ancho });
      y += 11;
    }
    y += 4;
  }

  // Detalle
  const col = { n: izq, desc: izq + 22, cant: izq + 310, precio: izq + 370, monto: izq + 450 };
  pdf.font('Helvetica-Bold').fontSize(8.5);
  pdf.text('N°', col.n, y).text('Descripción', col.desc, y).text('Cant.', col.cant, y, { width: 50, align: 'right' }).text('Precio', col.precio, y, { width: 70, align: 'right' }).text('Total', col.monto, y, { width: ancho - 450 + 0, align: 'right' });
  y += 13;
  pdf.moveTo(izq, y - 2).lineTo(izq + ancho, y - 2).lineWidth(0.5).stroke('#555');
  pdf.font('Helvetica').fontSize(8.5);
  for (const d of lista(doc.Detalle)) {
    const nombre = txt(d.NmbItem) + (d.IndExe ? ' (exento)' : '');
    const alto = pdf.heightOfString(nombre, { width: 280 });
    pdf.text(txt(d.NroLinDet), col.n, y).text(nombre, col.desc, y, { width: 280 });
    pdf.text(txt(d.QtyItem), col.cant, y, { width: 50, align: 'right' }).text(clp(d.PrcItem), col.precio, y, { width: 70, align: 'right' }).text(clp(d.MontoItem), col.monto, y, { width: ancho - 450, align: 'right' });
    y += Math.max(alto, 11) + 3;
    // La descripción (DscItem) va bajo el nombre, en letra menor: es parte del documento timbrado.
    const dsc = txt(d.DscItem);
    if (dsc) {
      pdf.fontSize(7.5).fillColor('#333');
      const altoDsc = pdf.heightOfString(dsc, { width: 280 });
      pdf.text(dsc, col.desc, y - 1, { width: 280 });
      pdf.fontSize(8.5).fillColor('#000');
      y += altoDsc + 3;
    }
  }

  // Totales
  y += 8;
  const filasTot: [string, unknown][] = [];
  if (totales.MntNeto !== undefined) filasTot.push(['Monto neto', totales.MntNeto]);
  if (totales.MntExe !== undefined) filasTot.push(['Monto exento', totales.MntExe]);
  if (totales.IVA !== undefined) filasTot.push([`IVA (${txt(totales.TasaIVA)}%)`, totales.IVA]);
  for (const r of lista(totales.ImptoReten)) filasTot.push([`Retención IVA cód. ${txt(r.TipoImp)} (${txt(r.TasaImp)}%)`, r.MontoImp]);
  filasTot.push(['TOTAL', totales.MntTotal]);
  for (const [k, v] of filasTot) {
    const total = k === 'TOTAL';
    pdf.font(total ? 'Helvetica-Bold' : 'Helvetica').fontSize(total ? 10 : 8.5);
    // Etiqueta ancha (130 pt): «Retención IVA cód. 15 (19%)» cabe en una línea y no pisa la fila siguiente.
    pdf.text(k, izq + 280, y, { width: 130, lineBreak: false }).text(clp(v), izq + 410, y, { width: ancho - 410, align: 'right' });
    y += total ? 15 : 12;
  }

  // Timbre: abajo a la izquierda, a ≥2 cm del borde, con sus leyendas.
  const anchoTimbre = 7.5 * CM;
  const altoTimbre = 3.6 * CM;
  const ty = pdf.page.height - 1.5 * CM - altoTimbre - 3 * 10;
  pdf.image(png, 2 * CM, ty, { fit: [anchoTimbre, altoTimbre] });
  pdf.font('Helvetica').fontSize(7).fillColor('#000');
  pdf.text('Timbre Electrónico SII', 2 * CM, ty + altoTimbre + 3, { width: anchoTimbre, align: 'center', lineBreak: false });
  pdf.text(`Res. ${empresa.resolucionNumero} de ${empresa.resolucionFecha.getUTCFullYear()} - Verifique documento: www.sii.cl`, 2 * CM, ty + altoTimbre + 12, { width: anchoTimbre, align: 'center', lineBreak: false });

  if (cedible) dibujarAcuse(pdf, ty);
}

/**
 * Pie de la copia cedible: a la derecha del timbre, el recuadro de acuse de recibo (Nombre, R.U.T., Fecha, Recinto,
 * Firma), debajo la declaración de la Ley 19.983 y, sobre el recuadro, la leyenda «CEDIBLE».
 * Todo con lineBreak:false o dentro del margen: pdfkit agrega una página si un texto cae bajo el margen inferior.
 */
function dibujarAcuse(pdf: PDFKit.PDFDocument, ty: number): void {
  const x = 10.2 * CM;
  const w = pdf.page.width - 1.5 * CM - x;
  const fila = 16;
  const filas = ['Nombre', 'R.U.T.', 'Fecha', 'Recinto', 'Firma'];
  pdf.fillColor('#000').font('Helvetica-Bold').fontSize(10).text('CEDIBLE', x, ty - 14, { width: w, align: 'right', lineBreak: false });
  pdf.lineWidth(0.5).strokeColor('#000').rect(x, ty, w, fila * filas.length).stroke();
  filas.forEach((nombre, i) => {
    const fy = ty + i * fila;
    if (i > 0) pdf.moveTo(x, fy).lineTo(x + w, fy).stroke();
    pdf.font('Helvetica-Bold').fontSize(7).text(`${nombre}:`, x + 4, fy + 5, { width: 50, lineBreak: false });
  });
  pdf.font('Helvetica').fontSize(6).text(DECLARACION_LEY_19983, x, ty + fila * filas.length + 4, { width: w });
}
