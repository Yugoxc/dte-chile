import { request, type Dispatcher } from 'undici';
import { XMLParser } from 'fast-xml-parser';
import { ErrorSii } from './errores';

// Cliente SOAP mínimo para los servicios .jws del SII (estilo rpc/encoded,
// según los WSDL de los manuales del SII). No vale la pena una librería SOAP:
// son cuatro llamadas con parámetros string y respuesta string.

export interface OpcionesHttp {
  /** Para pruebas: un MockAgent de undici. */
  dispatcher?: Dispatcher;
  /** Tiempo máximo de espera por respuesta, en ms. */
  timeoutMs?: number;
}

export function escaparXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function sobreSoap(namespace: string, metodo: string, params: Record<string, string>): string {
  const cuerpo = Object.entries(params)
    .map(([k, v]) => `<${k} xsi:type="xsd:string">${escaparXml(v)}</${k}>`)
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" ' +
    'xmlns:SOAP-ENC="http://schemas.xmlsoap.org/soap/encoding/" ' +
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" ' +
    'SOAP-ENV:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<SOAP-ENV:Body><m:${metodo} xmlns:m="${namespace}">${cuerpo}</m:${metodo}></SOAP-ENV:Body></SOAP-ENV:Envelope>`
  );
}

/**
 * Sobre SOAP 1.1 rpc/literal limpio, como lo declara el WSDL del registro de reclamos: sin `encodingStyle` y sin
 * `xsi:type` en las partes (el estilo `encoded` de `sobreSoap` es el de los .jws de la etapa 1).
 */
export function sobreSoapLiteral(namespace: string, metodo: string, params: Record<string, string>): string {
  const cuerpo = Object.entries(params)
    .map(([k, v]) => `<${k}>${escaparXml(v)}</${k}>`)
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">' +
    `<soapenv:Body><m:${metodo} xmlns:m="${namespace}">${cuerpo}</m:${metodo}></soapenv:Body></soapenv:Envelope>`
  );
}

const parser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  parseTagValue: false, // los códigos del SII son texto («00», «-3», «EPR»): sin convertir a número
  trimValues: true,
});

/** Parsea un XML a objeto sin prefijos de namespace ni conversión de tipos. */
export function parsearXml(xml: string): Record<string, unknown> {
  return parser.parse(xml) as Record<string, unknown>;
}

/** Valor de retorno crudo (texto u objeto) del primer hijo de la respuesta del método. */
function retornoDeSobre(xml: string): unknown {
  const obj = parsearXml(xml) as { Envelope?: { Body?: Record<string, Record<string, unknown>> } };
  const cuerpo = obj.Envelope?.Body;
  if (!cuerpo) throw new ErrorSii('respuesta SOAP sin cuerpo', 'SOAP', true);
  const fault = (cuerpo as Record<string, unknown>).Fault as { faultstring?: string; detail?: { Exception?: { message?: unknown } } } | undefined;
  if (fault) {
    // El registro de reclamos declara una falla `Exception` con `message` en `detail` (WSDL): es el motivo real.
    const motivo = fault.detail?.Exception?.message;
    const base = String(fault.faultstring ?? 'sin detalle');
    throw new ErrorSii(`falla SOAP: ${base}${typeof motivo === 'string' && motivo.trim() ? `: ${motivo.trim()}` : ''}`, 'SOAP_FAULT', true);
  }
  const metodoResp = Object.values(cuerpo)[0];
  // Un método sin valor de retorno llega como `<xResponse/>` (cadena vacía): se trata como «sin retorno».
  return metodoResp && typeof metodoResp === 'object' ? Object.values(metodoResp)[0] : undefined;
}

function respuestaDeSobre(xml: string): string {
  const retorno = retornoDeSobre(xml);
  if (typeof retorno !== 'string') throw new ErrorSii('respuesta SOAP sin valor de retorno', 'SOAP', true);
  return retorno;
}

async function enviarSoap(
  url: string,
  namespace: string,
  metodo: string,
  params: Record<string, string>,
  opts: OpcionesHttp & { cookieToken?: string; literal?: boolean },
): Promise<string> {
  let res;
  try {
    res = await request(url, {
      method: 'POST',
      dispatcher: opts.dispatcher,
      headers: {
        'content-type': 'text/xml; charset=UTF-8',
        soapaction: '""',
        ...(opts.cookieToken ? { cookie: `TOKEN=${opts.cookieToken}` } : {}),
      },
      body: (opts.literal ? sobreSoapLiteral : sobreSoap)(namespace, metodo, params),
      headersTimeout: opts.timeoutMs ?? 30_000,
      bodyTimeout: opts.timeoutMs ?? 30_000,
    });
  } catch (e) {
    // Red caída, DNS, TLS o timeout: el SII no respondió, se puede reintentar.
    throw new ErrorSii(`sin respuesta del SII: ${e instanceof Error ? e.message : 'error de red'}`, 'RED', true);
  }
  const texto = await res.body.text();
  // Cualquier HTTP de error (401, 403, 404, 408, 429, 5xx…) es de infraestructura, no un veredicto
  // sobre el documento: se reintenta. Los veredictos vienen dentro del XML de respuesta.
  if (res.statusCode >= 400) {
    // SOAP 1.1 entrega las fallas con HTTP 500: si el cuerpo es una falla del servicio se muestra su motivo.
    if (opts.literal && /Fault/.test(texto)) {
      try {
        retornoDeSobre(texto);
      } catch (e) {
        if (e instanceof ErrorSii && e.codigo === 'SOAP_FAULT') throw e;
      }
    }
    throw new ErrorSii(`el SII respondió HTTP ${res.statusCode}`, `HTTP_${res.statusCode}`, true);
  }
  return texto;
}

/** Llama un método del SII y devuelve el XML interno (ya decodificado) de la respuesta. */
export async function llamarSoap(
  url: string,
  namespace: string,
  metodo: string,
  params: Record<string, string>,
  opts: OpcionesHttp & { cookieToken?: string } = {},
): Promise<string> {
  return respuestaDeSobre(await enviarSoap(url, namespace, metodo, params, opts));
}

/**
 * Igual que `llamarSoap` pero para servicios SOAP rpc/literal (JAX-WS) cuyo retorno no es un string con XML
 * escapado sino elementos anidados (p. ej. el registro de reclamos), con sobre literal limpio (sin `encodingStyle`
 * ni `xsi:type`). Devuelve el retorno ya parseado: un string si el método devuelve un valor simple, un objeto si
 * devuelve una estructura.
 */
export async function llamarSoapEstructurado(
  url: string,
  namespace: string,
  metodo: string,
  params: Record<string, string>,
  opts: OpcionesHttp & { cookieToken?: string } = {},
): Promise<unknown> {
  const retorno = retornoDeSobre(await enviarSoap(url, namespace, metodo, params, { ...opts, literal: true }));
  if (retorno === undefined) throw new ErrorSii('respuesta SOAP sin valor de retorno', 'SOAP', true);
  return retorno;
}
