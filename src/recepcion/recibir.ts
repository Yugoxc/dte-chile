import { createHash } from 'node:crypto';
import type { Empresa } from '../generated/prisma/client';
import type { Dependencias } from '../dependencias';
import type { MensajeBuzon } from '../correo/buzon';
import type { EnviarCorreo } from '../correo/graph';
import { secretoDeWebhook } from '../auth/servicios';
import { certificadoDeEmpresa } from '../emision/certificados';
import { notificar } from '../notificaciones/webhooks';
import { aIso88591 } from '../sii/codificacion';
import { correoIntercambioDe } from '../sii/directorio';
import type { OpcionesHttp } from '../sii/soap';
import type { ClienteSii, NotificarRecibido } from '../trabajos/dependencias';
import { conReintentoDeToken, tokenDelSii } from '../trabajos/token';
import type { Ambiente } from '../sii/ambientes';
import { plazoDesde } from './acciones';
import { normalizarRut } from '../rut';
import { ErrorEnvioIlegible, leerEnvioDte, type EnvioLeido } from './leer-envio';
import { armarRespuestaArchivoIlegible, armarRespuestaRecepcion, claveDte, codigoRecepcion, ENV_CONFORME, type Receptor } from './respuestas';

export interface DependenciasRecepcion extends Pick<Dependencias, 'prisma' | 'almacen' | 'llaveMaestra' | 'reloj' | 'alertar'> {
  enviarCorreo: EnviarCorreo;
  notificarRecibido: NotificarRecibido;
  /** Para preguntarle al SII cuándo recibió cada documento (de ahí corre el plazo). Sin él (o si falla) el plazo queda null y lo completa `vigilar-plazos`. */
  clienteSii?: ClienteSii;
}

export interface ResultadoRecepcion {
  /** Cómo queda el adjunto en `CorreoProcesado`. */
  resultado: 'procesado' | 'sin_envio' | 'ilegible';
  /** EstadoRecepEnv que se le respondió al emisor; null si no se respondió nada. */
  codigoEnvio: number | null;
  /** Ids de los `Recibido` creados ahora (no incluye los que ya existían). */
  recibidos: string[];
  detalle?: string;
}

const MIME_XML = 'application/xml';
// Un envío puede traer cientos de DTE y cada consulta al SII es una llamada: se preguntan las fechas de los primeros y
// el resto las completa `vigilar-plazos`, para no alargar la recepción (ni el acuse) con un envío enorme.
const MAX_CONSULTAS_FECHA_POR_ENVIO = 20;
// Para un archivo ilegible solo se mira el comienzo: la carátula (con el RutEmisor) va primero y así el
// escaneo no depende de qué tan grande o malicioso sea el resto.
const CABECERA_ILEGIBLE = 64 * 1024;

/** RUT canónico, o null si no tiene forma de RUT. Solo mira la forma: el dígito verificador es asunto del SII. */
const canonico = (rut: string): string | null => {
  try {
    return normalizarRut(rut);
  } catch {
    return null;
  }
};

const mismoRut = (a: string, b: string): boolean => {
  try {
    return normalizarRut(a) === normalizarRut(b);
  } catch {
    return false;
  }
};

/** El nombre del archivo lo elige quien escribe el correo: va al XSD (≤ 80) y al ISO-8859-1 sin poder romperlos. */
const nombreSeguro = (nombre: string): string => nombre.replace(/[^\x20-\x7e\xa0-\xff]/g, '_').slice(0, 80) || 'envio.xml';

// Con el ambiente: el folio N de una prueba (NroResol 0) y el folio N real del mismo emisor no pueden pisarse el XML.
const claveRecibido = (empresaRut: string, ambiente: Ambiente, emisorRut: string, tipo: number, folio: number) => `recibidos/${empresaRut}/${ambiente}/${emisorRut}/${tipo}/${folio}.xml`;

/** IdRespuesta y CodEnvio: un número único (secuencia de la base) por respuesta que sale. */
export async function siguienteNumero(prisma: Pick<Dependencias['prisma'], '$queryRaw'>): Promise<number> {
  const [fila] = await prisma.$queryRaw<{ n: bigint }[]>`SELECT nextval('"RespuestaIntercambioSeq"') AS n`;
  return Number(fila.n);
}

async function mandarAcuse(deps: DependenciasRecepcion, destino: string, xml: string, id: number): Promise<void> {
  await deps.enviarCorreo({
    para: [destino],
    asunto: 'Respuesta de recepción de documentos tributarios electrónicos',
    html: '<p>Se adjunta la respuesta de intercambio (RespuestaDTE) al envío de documentos tributarios electrónicos recibido.</p>',
    adjuntos: [{ nombre: `RespuestaDTE-${id}.xml`, tipo: MIME_XML, contenido: aIso88591(xml) }],
  });
}

/**
 * Un XML que no se pudo leer. Solo se contesta (código 91 al REMITENTE del correo, porque el emisor no es
 * confiable ni conocido) si el texto dice «EnvioDTE», o sea, parece un envío cortado o dañado y no un XML
 * cualquiera, y si se alcanza a leer el RUT del emisor (la carátula de la respuesta lo exige).
 */
async function ilegible(deps: DependenciasRecepcion, empresa: Empresa, xml: Buffer, correo: MensajeBuzon, nombreArchivo: string, error: unknown): Promise<ResultadoRecepcion> {
  const motivo = error instanceof Error ? error.message.slice(0, 200) : 'error';
  const causa = error instanceof ErrorEnvioIlegible ? error.causa : 'no_parsea';
  const base = { resultado: 'ilegible' as const, recibidos: [] as string[] };
  if (causa === 'tamano') return { ...base, codigoEnvio: null, detalle: `${nombreArchivo}: ${motivo}` };

  const texto = xml.subarray(0, CABECERA_ILEGIBLE).toString('latin1');
  if (!texto.includes('EnvioDTE')) return { ...base, codigoEnvio: null, detalle: `${nombreArchivo}: XML ilegible que no parece un EnvioDTE (${motivo})` };
  const rut = canonico(/<(?:[A-Za-z0-9_-]+:)?RutEmisor>\s*([0-9.]{1,10}-[0-9kK])\s*</.exec(texto)?.[1] ?? '');
  if (!rut || !correo.remitente) {
    return { ...base, codigoEnvio: null, detalle: `${nombreArchivo}: EnvioDTE ilegible (${motivo}); sin RutEmisor legible no se pudo responder` };
  }
  const cert = certificadoDeEmpresa(empresa, deps.llaveMaestra);
  const id = await siguienteNumero(deps.prisma);
  const respuesta = armarRespuestaArchivoIlegible(rut, { rut: empresa.rut, correo: empresa.correoIntercambio }, cert, deps.reloj(), nombreSeguro(nombreArchivo), { idRespuesta: id, codEnvio: id });
  await mandarAcuse(deps, correo.remitente, respuesta, id);
  return { ...base, codigoEnvio: 91, detalle: `${nombreArchivo}: EnvioDTE ilegible (${motivo}); se respondió 91` };
}

/**
 * Recibe un adjunto XML del buzón. Qué hace según lo que sea:
 *  - Un XML bien formado que no es EnvioDTE: `sin_envio`, sin respuesta (no es para nosotros).
 *  - Un XML que no se lee: `ilegible`, con acuse 91 solo si dice «EnvioDTE» (ver `ilegible`).
 *  - Un EnvioDTE: se calcula qué se le responde (esquema, firma, RUT receptor, repetidos), se guarda el XML
 *    original en el almacén, se crea un `Recibido` por cada DTE con código 0 (los demás no se guardan), se avisa
 *    por webhook y se manda el acuse (`RespuestaDTE`) al correo de intercambio del emisor según el directorio o,
 *    si no figura, al remitente del correo.
 *
 * Es reanudable: `Recibido.correoId` es el id del correo, así que reprocesar ESE correo (tras un fallo al
 * mandar el acuse, por ejemplo) no cuenta sus propios DTE como «repetidos» ni los crea ni los avisa dos veces.
 * La firma y el timbre prueban integridad, no que el emisor sea quien dice: el certificado y el CAF vienen
 * dentro del documento.
 */
export async function recibirEnvio(deps: DependenciasRecepcion, empresa: Empresa, xml: Buffer, correo: MensajeBuzon, nombreArchivo = 'envio.xml'): Promise<ResultadoRecepcion> {
  let envio: EnvioLeido;
  try {
    envio = leerEnvioDte(xml);
  } catch (e) {
    if (e instanceof ErrorEnvioIlegible && e.causa === 'no_es_envio') return { resultado: 'sin_envio', codigoEnvio: null, recibidos: [], detalle: `${nombreArchivo}: es un XML pero no un EnvioDTE` };
    // Cualquier otra falla de lectura (incluida una excepción de xmllint con una entrada patológica) es un
    // problema del archivo, no nuestro: no se reintenta.
    return ilegible(deps, empresa, xml, correo, nombreArchivo, e);
  }
  // Nuestro propio envío de intercambio, que quedó en «Enviados» del mismo buzón: no se responde a sí mismo.
  if (mismoRut(envio.rutEmisor, empresa.rut)) return { resultado: 'sin_envio', codigoEnvio: null, recibidos: [], detalle: `${nombreArchivo}: EnvioDTE emitido por la propia empresa` };

  // El ambiente del documento sale de la resolución con que su emisor armó el envío (NroResol 0 = certificación), NO del
  // de la empresa: un envío con resolución real que llega mientras la empresa aún está en certificación es un documento
  // de proveedor de verdad y debe consultarse en palena y cruzarse con lo que el SII registró. Si el SII manda por correo el set de
  // intercambio de certificación (por verificar), llegaría con NroResol 0 y quedaría como `certificacion`
  // (acuse real al directorio de certificación, webhook con ese ambiente); si no lo manda, quien opera el servicio lo baja a mano y usa
  // el script `intercambio`. Sin NroResol legible se cae al de la empresa.
  const ambienteDte: Ambiente = envio.numeroResolucion === null ? (empresa.ambiente as Ambiente) : envio.numeroResolucion === 0 ? 'certificacion' : 'produccion';
  // Los DTE que ya tenemos, para que `codigoRecepcion` marque los repetidos (código 4). Los del mismo correo
  // (un reintento) no cuentan como repetidos.
  const emisores = [...new Set(envio.dtes.flatMap((d) => canonico(d.rutEmisor) ?? []))];
  const existentes =
    emisores.length === 0
      ? []
      : await deps.prisma.recibido.findMany({
          where: { empresaId: empresa.id, ambiente: ambienteDte, emisorRut: { in: emisores }, folio: { in: envio.dtes.map((d) => d.folio) } },
          select: { id: true, emisorRut: true, tipo: true, folio: true, correoId: true, fechaEmision: true, montoNeto: true, montoExento: true, montoIva: true, montoTotal: true, alertas: true },
        });
  const deOtroCorreo = new Map(existentes.filter((x) => x.correoId !== correo.id).map((x) => [`${x.emisorRut}|${x.tipo}|${x.folio}`, x]));
  const yaRecibido = (rut: string, tipo: number, folio: number): boolean => {
    try {
      return deOtroCorreo.has(`${normalizarRut(rut)}|${tipo}|${folio}`);
    } catch {
      return false;
    }
  };
  const codigos = codigoRecepcion(envio, empresa.rut, yaRecibido);

  // El acuse se arma ANTES de tocar el almacén o la base: valida contra el XSD y puede fallar con valores
  // raros de un tercero; así un fallo acá no deja datos a medias.
  const receptor: Receptor = { rut: empresa.rut, correo: empresa.correoIntercambio };
  const cert = certificadoDeEmpresa(empresa, deps.llaveMaestra);
  const idRespuesta = await siguienteNumero(deps.prisma);
  const respuesta = armarRespuestaRecepcion(envio, receptor, cert, deps.reloj(), nombreSeguro(nombreArchivo), yaRecibido, { idRespuesta, codEnvio: idRespuesta });

  // Un DTE por clave (un folio repetido dentro del envío se guarda una vez) y solo los de código 0.
  const vistos = new Set<string>();
  const aGuardar =
    codigos.envio === ENV_CONFORME
      ? envio.dtes.filter((d) => {
          const k = claveDte(d.tipo, d.folio);
          if (vistos.has(k) || codigos.porDte.get(k) !== 0) return false;
          vistos.add(k);
          return true;
        })
      : [];

  const creados: string[] = [];
  if (aGuardar.length > 0) {
    // El original va una sola vez, bajo la clave de su primer DTE; los demás DTE del envío apuntan al mismo
    // objeto (un envío de 500 DTE no debe escribir 500 copias). Nunca pisa el de otro correo: un DTE ya
    // recibido por otro correo es código 4 y no llega hasta acá.
    const primero = aGuardar[0];
    const xmlClave = claveRecibido(empresa.rut, ambienteDte, normalizarRut(primero.rutEmisor), primero.tipo, primero.folio);
    await deps.almacen.guardar(xmlClave, xml, MIME_XML);
    const filas = await deps.prisma.recibido.createManyAndReturn({
      skipDuplicates: true,
      data: aGuardar.map((d) => ({
        empresaId: empresa.id,
        ambiente: ambienteDte,
        emisorRut: normalizarRut(d.rutEmisor),
        emisorRazonSocial: d.razonSocialEmisor,
        tipo: d.tipo,
        folio: d.folio,
        fechaEmision: new Date(d.fechaEmision),
        montoNeto: d.montoNeto,
        montoExento: d.montoExento,
        montoIva: d.montoIva,
        montoTotal: d.montoTotal,
        xmlClave,
        correoId: correo.id,
        codigoRecepcion: 0,
        firmaOk: d.firmaOk,
        tedOk: d.tedOk,
      })),
    });
    // El plazo de reclamo corre desde que el SII recibió el documento: se pregunta ANTES del webhook para que lo
    // lleve. Un token por envío; si el SII o el token fallan se deja de preguntar (no se frena el acuse) y
    // `vigilar-plazos` completa las fechas que falten.
    let token: string | undefined;
    let siiCaido = false;
    let consultas = 0;
    for (let f of filas) {
      creados.push(f.id);
      if (deps.clienteSii && !siiCaido && consultas < MAX_CONSULTAS_FECHA_POR_ENVIO) {
        consultas++;
        try {
          const certSii = certificadoDeEmpresa(empresa, deps.llaveMaestra);
          const conSii = { clienteSii: deps.clienteSii };
          token ??= await tokenDelSii(conSii, ambienteDte, certSii);
          // Un token que el SII rechaza se renueva y se reintenta una vez (si no, el caché lo seguiría entregando).
          const ref = { token };
          const fecha = await conReintentoDeToken(conSii, ambienteDte, certSii, ref, (t) => deps.clienteSii!.consultarFechaRecepcion(ambienteDte, t, { emisorRut: f.emisorRut, tipo: f.tipo, folio: f.folio }));
          token = ref.token;
          if (fecha) f = await deps.prisma.recibido.update({ where: { id: f.id }, data: { fechaRecepcionSii: fecha, plazoVenceEl: plazoDesde(fecha) } });
        } catch (e) {
          siiCaido = true;
          console.error(`recibir: no se pudo consultar la fecha de recepción en el SII (${e instanceof Error ? e.message : 'error'}); queda para vigilar-plazos`);
        }
      }
      // Un webhook caído no puede dejar el correo sin acuse ni sin registrar: se alerta y se sigue.
      try {
        await deps.notificarRecibido(empresa.rut, {
          tipo: 'documento_recibido',
          recibidoId: f.id,
          ambiente: ambienteDte,
          emisorRut: f.emisorRut,
          documentoTipo: f.tipo,
          folio: f.folio,
          montoTotal: f.montoTotal,
          plazoVenceEl: f.plazoVenceEl?.toISOString() ?? null,
        });
      } catch (e) {
        await deps.alertar('Aviso de documento recibido sin entregar', `Recibido ${f.id} (${f.emisorRut}, tipo ${f.tipo}, folio ${f.folio}): ${e instanceof Error ? e.message : 'error'}`);
      }
    }
  }

  // Un DTE «repetido» de otro correo que NO dice lo mismo que el que ya guardamos es sospechoso (ver `folioEnConflicto`).
  const conflictos = await registrarConflictos(deps, empresa, ambienteDte, envio, codigos, deOtroCorreo, xml, correo);

  // El directorio manda sobre el remitente: así una respuesta no se desvía a una dirección que elige el atacante.
  const nota = conflictos.length > 0 ? ` | FOLIO EN CONFLICTO: ${conflictos.join(', ')}` : '';
  const destino = (await correoIntercambioDe(deps.prisma, ambienteDte, envio.rutEmisor)) ?? correo.remitente;
  if (!destino) return { resultado: 'procesado', codigoEnvio: codigos.envio, recibidos: creados, detalle: `${nombreArchivo}: sin dirección a quien responder${nota}` };
  await mandarAcuse(deps, destino, respuesta, idRespuesta);
  return { resultado: 'procesado', codigoEnvio: codigos.envio, recibidos: creados, detalle: `${nombreArchivo}: respuesta ${codigos.envio} a ${destino}${nota}` };
}

type FilaExistente = { id: string; fechaEmision: Date; montoNeto: bigint | null; montoExento: bigint | null; montoIva: bigint | null; montoTotal: bigint; alertas: unknown };

/**
 * La firma y el timbre de un DTE solo prueban integridad: el certificado y el CAF viajan dentro del documento, así que
 * un tercero con llaves propias puede fabricar un «CAF» a nombre de otro emisor, llegar primero y ocupar su folio; el
 * documento legítimo, al llegar después, cae en código 4 y no se guarda. No se puede impedir desde acá (eso lo
 * resuelve el cruce con lo que el SII tiene registrado), pero sí dejar rastro: si el repetido que llega de OTRO correo difiere en montos o
 * fecha de lo ya guardado, se alerta (una vez por documento), se guarda el XML original del correo en conflicto bajo
 * una clave aparte y se anota en `Recibido.alertas.conflicto`. La fila existente NO se reemplaza ni se toca más.
 * (El receptor no se compara: un DTE llega a código 4 solo si ya pasó la revisión de RUT receptor.)
 */
async function registrarConflictos(
  deps: DependenciasRecepcion,
  empresa: Empresa,
  ambiente: Ambiente,
  envio: EnvioLeido,
  codigos: ReturnType<typeof codigoRecepcion>,
  deOtroCorreo: Map<string, FilaExistente>,
  xml: Buffer,
  correo: MensajeBuzon,
): Promise<string[]> {
  if (codigos.envio !== ENV_CONFORME) return [];
  const hash = createHash('sha256').update(correo.id).digest('hex').slice(0, 24);
  const descripciones: string[] = [];
  const vistos = new Set<string>();
  let claveXml: string | null = null;
  for (const d of envio.dtes) {
    const k = claveDte(d.tipo, d.folio);
    const emisor = canonico(d.rutEmisor);
    if (vistos.has(k) || codigos.porDte.get(k) !== 4 || !emisor) continue;
    vistos.add(k);
    const previo = deOtroCorreo.get(`${emisor}|${d.tipo}|${d.folio}`);
    if (!previo) continue;
    const distinto =
      previo.montoTotal !== d.montoTotal ||
      previo.montoNeto !== d.montoNeto ||
      previo.montoExento !== d.montoExento ||
      previo.montoIva !== d.montoIva ||
      previo.fechaEmision.toISOString().slice(0, 10) !== d.fechaEmision;
    if (!distinto) continue;

    // Un envío con varios DTE en conflicto guarda su original una sola vez, bajo el primero.
    if (!claveXml) {
      claveXml = `recibidos/${empresa.rut}/${ambiente}/${emisor}/${d.tipo}/${d.folio}.conflicto-${hash}.xml`;
      await deps.almacen.guardar(claveXml, xml, MIME_XML);
    }
    const alertas = (previo.alertas && typeof previo.alertas === 'object' ? previo.alertas : {}) as { conflicto?: { correoId: string; xmlClave: string; el: string }[] };
    const lista = alertas.conflicto ?? [];
    const texto = `${emisor} tipo ${d.tipo} folio ${d.folio} (${claveXml})`;
    descripciones.push(texto);
    // Reprocesar el mismo correo no repite la anotación ni la alerta.
    if (lista.some((c) => c.correoId === correo.id)) continue;
    await deps.prisma.recibido.update({
      where: { id: previo.id },
      data: { alertas: { ...alertas, conflicto: [...lista, { correoId: correo.id, xmlClave: claveXml, el: deps.reloj().toISOString() }] } },
    });
    // Una alerta por documento: los conflictos siguientes del mismo folio solo se anotan.
    if (lista.length === 0) {
      await deps.alertar(
        'Folio recibido en conflicto',
        `Ya había un DTE ${emisor} tipo ${d.tipo} folio ${d.folio} (Recibido ${previo.id}) y otro correo trae el mismo folio con datos distintos: total ${d.montoTotal} y fecha ${d.fechaEmision}, contra total ${previo.montoTotal} y fecha ${previo.fechaEmision.toISOString().slice(0, 10)}. ` +
          `Uno de los dos es falso o está alterado (la firma y el timbre no prueban quién lo emitió). El XML del segundo quedó en ${claveXml}; el registro existente no se tocó. Verificar con el emisor y con el SII.`,
      );
    }
  }
  return descripciones;
}

/** Webhook `documento_recibido` a todo servicio con webhook cuya lista de empresas incluya el RUT. */
export function crearNotificarRecibido(deps: Pick<Dependencias, 'prisma' | 'alertar' | 'llaveMaestra'>, opts: OpcionesHttp & { dormir?: (ms: number) => Promise<void> } = {}): NotificarRecibido {
  return async (empresaRut, evento) => {
    const servicios = await deps.prisma.servicio.findMany({ where: { empresas: { has: empresaRut }, webhookUrl: { not: null } } });
    for (const s of servicios) {
      try {
        await notificar({ webhookUrl: s.webhookUrl, webhookSecreto: secretoDeWebhook(s, deps.llaveMaestra) }, evento, opts);
      } catch (e) {
        await deps.alertar('Webhook sin respuesta', `Servicio ${s.nombre}, documento recibido ${evento.recibidoId}: ${e instanceof Error ? e.message : 'error'}`);
      }
    }
  };
}
