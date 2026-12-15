// Hosts y rutas del SII. Fuente (revisada el 2026-12-06):
//  - Instructivo técnico: https://www.sii.cl/factura_electronica/factura_mercado/instructivo.htm
//  - Autenticación (OI2003_AUTAUTOM_MDE_1.9, capítulo 7): producción usa palena.sii.cl y
//    «para el ambiente de certificación solo se debe cambiar palena.sii.cl por maullin.sii.cl».
//    Servicios CrSeed.jws y GetTokenFromSeed.jws bajo /DTEWS/.
//    https://www.sii.cl/factura_electronica/factura_mercado/autenticacion.pdf
//  - Envío (OI2003_UPDTE_MDE_1.5, cap. 2 y 3): POST multipart a /cgi_dte/UPL/DTEUpload con cookie TOKEN.
//    https://www.sii.cl/factura_electronica/factura_mercado/envio.pdf
//  - Estado de envío (QueryEstUp.jws) y estado de DTE (QueryEstDte.jws), también bajo /DTEWS/.
//    https://www.sii.cl/factura_electronica/factura_mercado/estado_envio.pdf y estado_dte.pdf
export type Ambiente = 'certificacion' | 'produccion';

const HOSTS: Record<Ambiente, string> = {
  certificacion: 'maullin.sii.cl',
  produccion: 'palena.sii.cl',
};

export const RUTAS = {
  semilla: '/DTEWS/CrSeed.jws',
  token: '/DTEWS/GetTokenFromSeed.jws',
  subida: '/cgi_dte/UPL/DTEUpload',
  estadoEnvio: '/DTEWS/QueryEstUp.jws',
  estadoDte: '/DTEWS/QueryEstDte.jws',
  // VERIFICAR: ruta del archivo de contribuyentes autorizados a emitir DTE con su correo de intercambio
  // (sección «Empresas autorizadas / Registro de contribuyentes» del sitio de factura electrónica del SII).
  // Se asume descarga directa con la cookie TOKEN, como la subida; confirmarla contra maullin con el certificado real.
  directorio: '/cvc_cgi/dte/ce_empresas_dwnld',
} as const;

// El servicio «Registro de Aceptación o Reclamo de un DTE» vive en otros hosts que el resto de los servicios de
// factura electrónica (ws1/ws2, no palena/maullin). Producción (ws1.sii.cl) y la ruta salen del WSDL bajado de
// https://ws1.sii.cl/WSREGISTRORECLAMODTE/registroreclamodteservice?wsdl (2026-12-06).
// VERIFICAR: ws2.sii.cl para certificación no está confirmado (se deduce por analogía con ws1); probar la
// llamada contra certificación con un token real.
const HOSTS_RECLAMOS: Record<Ambiente, string> = {
  certificacion: 'ws2.sii.cl',
  produccion: 'ws1.sii.cl',
};

// Ruta del servicio (soap:address del WSDL); se autentica con la cookie TOKEN del mismo ambiente.
export const RUTA_RECLAMOS = '/WSREGISTRORECLAMODTE/registroreclamodteservice';

export function hostSii(a: Ambiente): string {
  return HOSTS[a];
}

export function urlSii(a: Ambiente, ruta: string): string {
  return `https://${hostSii(a)}${ruta}`;
}

/** URL del servicio de aceptación y reclamo de DTE del ambiente. */
export function urlReclamos(a: Ambiente): string {
  return `https://${HOSTS_RECLAMOS[a]}${RUTA_RECLAMOS}`;
}
