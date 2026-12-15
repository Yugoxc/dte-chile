/**
 * Clave del almacén de un documento emitido. Lleva el ambiente porque certificación y producción
 * numeran sus folios por separado desde 1: sin él, el folio 1 de producción pisaría al de certificación.
 */
export function claveEmitido(rutEmpresa: string, ambiente: string, tipo: number, folio: number, extension: 'xml' | 'pdf'): string {
  return `emitidos/${rutEmpresa}/${ambiente}/${tipo}/${folio}.${extension}`;
}

/**
 * Clave del almacén del EnvioDTE de un lote (certificación): un solo sobre con todos los DTE del set de pruebas o
 * de la simulación. Cada documento del lote guarda esta misma clave como `xmlClave`.
 */
export function claveLote(rutEmpresa: string, ambiente: string, setId: string): string {
  return `emitidos/${rutEmpresa}/${ambiente}/lotes/${setId}.xml`;
}
