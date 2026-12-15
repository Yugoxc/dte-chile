import { armarDte, type EntradaDocumento } from '../sii/dte';
import { armarEnvio } from '../sii/envio';
import { ErrorSii } from '../sii/errores';
import { esErrorDeToken } from '../sii/estado';
import { aIso88591 } from '../sii/codificacion';
import { diasParaVencer } from '../sii/certificado';
import { ErrorEntrada } from '../emision/errores';
import { claveEmitido } from '../emision/claves';
import { ErrorFolios, abrirCaf, reservarFolio, type AmbienteCaf } from '../emision/folios';
import { certificadoDeEmpresa } from '../emision/certificados';
import { alertarUnaVez, pasarARevision, registrarFalloInesperado, reiniciarFallosInesperados } from './alertas-documento';
import type { DependenciasWorker } from './dependencias';
import { esErrorDeAutenticacion, tokenDelSii } from './token';

// Espera entre reintentos (segundos): 1, 2, 5, 15, 30, 60 min y luego cada 60.
const ESPERA_EMISION = [60, 120, 300, 900, 1800, 3600];
// Espera (segundos) antes de cada una de las 3 consultas «¿recibiste el envío?» que preceden a
// repetir una subida ambigua: ≥ 2, 5 y 15 min entre ellas.
const ESPERA_VERIFICACION = [120, 300, 900];
// Pasadas 6 horas sin poder subir se avisa (una sola vez por documento).
const UMBRAL_ALERTA_MS = 6 * 60 * 60 * 1000;

export function esperaEmision(intentos: number): number {
  return ESPERA_EMISION[Math.min(Math.max(intentos - 1, 0), ESPERA_EMISION.length - 1)];
}

const fechaIso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Trabajo `emitir`: lleva un documento de en_cola a enviado. Está escrito para
 * poder correr de nuevo en cualquier punto sin repetir efectos: el folio y el
 * XML se guardan antes de subir, y lo ya hecho (folio, XML, trackId) se reutiliza.
 */
export async function emitir(deps: DependenciasWorker, documentoId: string): Promise<void> {
  try {
    await emitirPaso(deps, documentoId);
  } catch (e) {
    // Cualquier excepción que no sea del SII se cuenta (y al 5.º seguido se detiene y avisa);
    // se relanza mientras se reintenta para que pg-boss y el log la muestren.
    const detenido = await registrarFalloInesperado(deps, 'emitir', documentoId, { documentoId }, e, esperaEmision);
    if (!detenido) throw e;
    return;
  }
  await reiniciarFallosInesperados(deps, documentoId);
}

async function emitirPaso(deps: DependenciasWorker, documentoId: string): Promise<void> {
  const { prisma } = deps;
  const ahora = deps.reloj();
  let doc = await prisma.documento.findUnique({ where: { id: documentoId }, include: { empresa: true, envio: true } });
  if (!doc) return;
  if (doc.estado !== 'en_cola' && doc.estado !== 'firmado') return; // ya enviado o terminado
  const empresa = doc.empresa;

  const reintentar = async (segundos: number, detalle: string) => {
    await prisma.documento.update({ where: { id: doc!.id }, data: { detalleEstado: detalle, reintentoEl: new Date(ahora.getTime() + segundos * 1000) } });
    await deps.encolar('emitir', { documentoId: doc!.id }, { esperaSegundos: segundos });
  };
  // Pasadas 6 horas sin poder subir se avisa (una sola vez por documento).
  const avisarSiLlevaMucho = async (desde: Date, motivo: string) => {
    if (ahora.getTime() - desde.getTime() < UMBRAL_ALERTA_MS) return;
    await alertarUnaVez(deps, doc!.id, 'envio_lento', 'SII sin respuesta', `El documento ${doc!.id} (tipo ${doc!.tipo}, folio ${doc!.folio}) lleva más de 6 horas sin poder enviarse: ${motivo}`);
  };
  const avisarUnaVez = (tipo: string, asunto: string, detalle: string) => alertarUnaVez(deps, doc!.id, tipo, asunto, detalle);

  // ── 0. Certificado: jamás se intenta firmar con uno vencido ──
  const cert = certificadoDeEmpresa(empresa, deps.llaveMaestra);
  if (diasParaVencer(cert, ahora) < 0 || empresa.certificadoVenceEl <= ahora) {
    await avisarUnaVez('certificado_vencido', 'Certificado vencido', `El certificado de ${empresa.rut} está vencido: no se puede emitir. Renovarlo y cargarlo de nuevo.`);
    return reintentar(3600, 'certificado vencido: renovar y cargar de nuevo');
  }

  // ── 1. Folio (una sola vez por documento: queda asignado en la misma transacción) ──
  if (doc.folio === null) {
    try {
      // El CAF sale del ambiente del documento (reservarFolio lo lee de ahí), no del de la empresa.
      const r = await reservarFolio(prisma, empresa.id, doc.tipo, doc.id, {
        // Cada aviso de folios sale una sola vez por documento (no en cada reintento).
        alertar: (asunto, detalle) => alertarUnaVez(deps, doc!.id, `folios:${asunto}`, asunto, detalle).then(() => undefined),
        umbral: deps.umbralFolios,
      });
      doc = { ...doc, folio: r.folio, cafId: r.cafId };
    } catch (e) {
      if (!(e instanceof ErrorFolios)) throw e;
      return reintentar(1800, `sin folios del tipo ${doc.tipo}: cargar un CAF`);
    }
  }
  const folio = doc.folio!;

  // El CAF del folio debe ser del ambiente DEL DOCUMENTO (no el actual de la empresa: un documento de
  // certificación sigue en certificación aunque la empresa ya esté en producción). reservarFolio ya
  // lo garantiza al elegir el CAF; esto cubre un dato incoherente en un folio ya asignado: subir ese
  // XML timbrado a otro ambiente es un error, se detiene y se avisa.
  const ambiente = doc.ambiente as AmbienteCaf;
  const cafDelFolio = await prisma.caf.findUniqueOrThrow({ where: { id: doc.cafId! }, select: { ambiente: true } });
  if (cafDelFolio.ambiente !== ambiente) {
    const detalle = `el folio ${folio} es de un CAF de ${cafDelFolio.ambiente} y el documento es de ${ambiente}: no se emite`;
    await prisma.documento.update({ where: { id: doc.id }, data: { estado: 'error', detalleEstado: detalle, reintentoEl: null } });
    await avisarUnaVez('caf_otro_ambiente', 'CAF de otro ambiente', `Documento ${doc.id} (tipo ${doc.tipo}): ${detalle}`);
    await deps.notificarEstado(doc.id);
    return;
  }

  // ── 2. XML firmado (si ya existe no se rehace: es lo que debe subirse) ──
  if (!doc.xmlClave) {
    const caf = await prisma.caf.findUniqueOrThrow({ where: { id: doc.cafId! } });
    try {
      const dte = armarDte(doc.solicitud as unknown as EntradaDocumento, empresa, folio, abrirCaf(caf, deps.llaveMaestra), cert, ahora, {
        // Lo mismo que la ruta: total 0 solo para la nota 56/61 que corrige texto (armarDte lo comprueba); el resto sigue exigiendo total > 0.
        permitirTotalCero: true,
      });
      const xml = armarEnvio(
        [dte],
        {
          rutEmisor: empresa.rut,
          rutEnvia: cert.rutTitular,
          rutReceptor: '60803000-K',
          fechaResolucion: fechaIso(empresa.resolucionFecha),
          numeroResolucion: empresa.resolucionNumero,
        },
        cert,
        ahora,
      );
      const clave = claveEmitido(empresa.rut, ambiente, doc.tipo, folio, 'xml');
      await deps.almacen.guardar(clave, aIso88591(xml), 'application/xml');
      const envio = await prisma.envio.create({
        // creadoEl con el reloj inyectado (no el now() de la base): los umbrales de alerta de emitir y
        // seguir comparan contra `ahora`, y mezclar dos relojes los hacía depender de la hora real en las pruebas.
        data: { empresaId: empresa.id, xmlClave: clave, creadoEl: ahora },
      });
      doc = await prisma.documento.update({
        where: { id: doc.id },
        data: { xmlClave: clave, estado: 'firmado', envioId: envio.id, detalleEstado: null },
        include: { empresa: true, envio: true },
      });
    } catch (e) {
      if (e instanceof ErrorEntrada) {
        // Lo validó la ruta, así que llegar acá es un defecto nuestro: se detiene y se avisa.
        await prisma.documento.update({ where: { id: doc.id }, data: { estado: 'error', detalleEstado: `no se pudo armar el documento: ${e.message}` } });
        await deps.alertar('Documento no se pudo armar', `Documento ${doc.id} (tipo ${doc.tipo}, folio ${folio}): ${e.message}`);
        await deps.notificarEstado(doc.id);
        return;
      }
      throw e;
    }
  }

  // ── 3. Subida ──
  const envio = doc.envio ?? (await prisma.envio.findUniqueOrThrow({ where: { id: doc.envioId! } }));
  if (envio.trackId) {
    // Ya se subió (el worker murió antes de agendar el seguimiento): solo se retoma.
    await prisma.documento.update({ where: { id: doc.id }, data: { estado: 'enviado', reintentoEl: new Date(ahora.getTime() + 60_000) } });
    await deps.encolar('seguir', { envioId: envio.id }, { esperaSegundos: 60 });
    return;
  }

  const rutEnvia = cert.rutTitular;
  let ambigua = false; // la subida de ESTA ejecución falló sin que sepamos si llegó
  try {
    const xmlGuardado = await deps.almacen.leer(envio.xmlClave);
    if (!xmlGuardado) throw new Error(`no se encontró el XML ${envio.xmlClave} en el almacén`);
    const xml: Buffer = xmlGuardado;
    let token = await tokenDelSii(deps, ambiente, cert);

    // Una subida anterior pudo haber llegado al SII aunque haya fallado de nuestro lado (timeout
    // después de recibir, corte de la respuesta, el worker muerto subiendo). Subir de nuevo
    // podría duplicar el documento, así que antes se exige que `consultarDte` diga «no recibido»
    // en 3 consultas separadas (≥ 2, 5 y 15 min): el SII tarda en reflejar lo que recibió.
    if (envio.subidaAmbigua) {
      const requerida = ESPERA_VERIFICACION[Math.min(envio.verificacionesNoRecibido, ESPERA_VERIFICACION.length - 1)];
      const desde = (envio.ultimaVerificacion ?? ahora).getTime();
      const faltanMs = desde + requerida * 1000 - ahora.getTime();
      if (faltanMs > 0) {
        // Llegó antes de tiempo (barrido, reinicio): no se consulta ni se sube; se espera lo que falta.
        return reintentar(Math.ceil(faltanMs / 1000), 'verificando con el SII si recibió el envío anterior');
      }
      const estadoSii = await deps.clienteSii.consultarDte(ambiente, token, {
        rutConsultante: rutEnvia,
        rutEmisor: empresa.rut,
        rutReceptor: doc.receptorRut,
        tipo: doc.tipo,
        folio,
        fechaEmision: fechaIso(doc.fechaEmision),
        montoTotal: doc.montoTotal,
      });
      if (estadoSii.codigo === 'DNK') {
        // Lo recibió pero con otros datos: subirlo de nuevo no corresponde y aceptarlo tampoco.
        await prisma.envio.update({ where: { id: envio.id }, data: { estado: 'recibido_sin_trackid', subidaAmbigua: false } });
        await pasarARevision(deps, doc, 'revision_dte', 'Documento en revisión', `DNK: ${estadoSii.glosa}`);
        return;
      }
      if (estadoSii.codigo === 'DOK') {
        await prisma.envio.update({ where: { id: envio.id }, data: { estado: 'recibido_sin_trackid', intentos: 0, subidaAmbigua: false } });
        await prisma.documento.update({ where: { id: doc.id }, data: { estado: 'enviado', detalleEstado: 'el SII ya tenía el documento; se confirma por consulta de DTE', reintentoEl: new Date(ahora.getTime() + 60_000) } });
        await deps.encolar('seguir', { envioId: envio.id }, { esperaSegundos: 60 });
        await deps.notificarEstado(doc.id);
        return;
      }
      if (estadoSii.codigo !== 'FAU') {
        // Ni «recibido» ni «no recibido» (p. ej. FNA, EMP): no prueba nada; se reintenta sin contar.
        throw new ErrorSii(`la consulta de DTE no fue concluyente (${estadoSii.codigo}: ${estadoSii.glosa})`, `DTE_${estadoSii.codigo}`, true);
      }
      const cuenta = envio.verificacionesNoRecibido + 1;
      if (cuenta < ESPERA_VERIFICACION.length) {
        await prisma.envio.update({ where: { id: envio.id }, data: { verificacionesNoRecibido: cuenta, ultimaVerificacion: ahora } });
        await avisarSiLlevaMucho(envio.creadoEl, 'verificando con el SII si recibió el envío anterior');
        return reintentar(ESPERA_VERIFICACION[cuenta], `verificando con el SII si recibió el envío anterior (${cuenta} de ${ESPERA_VERIFICACION.length} sin registro)`);
      }
      // Tercera respuesta «no recibido» seguida: ahora sí se vuelve a subir.
    }

    // El intento se anota ANTES de subir y queda marcado como ambiguo: si el proceso muere en
    // medio, el reintento sabrá que no puede subir sin verificar.
    const subir = async (): Promise<string> => {
      await prisma.envio.update({
        where: { id: envio.id },
        data: { intentos: { increment: 1 }, proximoIntento: null, subidaAmbigua: true, verificacionesNoRecibido: 0, ultimaVerificacion: ahora },
      });
      ambigua = true;
      try {
        return await deps.clienteSii.subirEnvio(ambiente, token, rutEnvia, empresa.rut, xml);
      } catch (e) {
        // Un veredicto explícito del SII, o un HTTP 4xx, significa que el envío no se procesó:
        // repetirlo no puede duplicarlo.
        if (e instanceof ErrorSii && !subidaPudoLlegar(e)) {
          ambigua = false;
          await prisma.envio.update({ where: { id: envio.id }, data: { subidaAmbigua: false } });
        }
        throw e;
      }
    };
    let trackId: string;
    try {
      trackId = await subir();
    } catch (e) {
      // Token vencido en el SII (STATUS 5): se pide otro y se reintenta una vez de inmediato.
      if (e instanceof ErrorSii && (e.codigo === '5' || esErrorDeToken(e))) {
        deps.clienteSii.invalidarToken(ambiente, rutEnvia);
        token = await tokenDelSii(deps, ambiente, cert);
        trackId = await subir();
      } else {
        throw e;
      }
    }
    // intentos vuelve a 0: desde acá cuenta las consultas de seguimiento, no las subidas.
    await prisma.envio.update({
      where: { id: envio.id },
      data: { trackId, trackIds: { push: trackId }, estado: 'enviado', intentos: 0, subidaAmbigua: false, verificacionesNoRecibido: 0, ultimaVerificacion: null },
    });
    await prisma.documento.update({ where: { id: doc.id }, data: { estado: 'enviado', detalleEstado: null, reintentoEl: new Date(ahora.getTime() + 60_000) } });
    await deps.encolar('seguir', { envioId: envio.id }, { esperaSegundos: 60 });
    await deps.notificarEstado(doc.id);
  } catch (e) {
    if (!(e instanceof ErrorSii)) throw e;
    if (!e.reintentable) {
      // El SII rechazó el envío mismo (esquema, firma, permisos): repetirlo no lo arregla.
      await prisma.documento.update({ where: { id: doc.id }, data: { estado: 'error', detalleEstado: e.message } });
      await deps.alertar('Envío rechazado por el SII', `Documento ${doc.id} (tipo ${doc.tipo}, folio ${folio}): ${e.message}`);
      await deps.notificarEstado(doc.id);
      return;
    }
    if (esErrorDeAutenticacion(e)) await avisarUnaVez('autenticacion', 'No se pudo autenticar con el SII', `Documento ${doc.id} (tipo ${doc.tipo}, folio ${folio}): ${e.message}. Se reintenta solo; revisar el certificado y los permisos en el SII.`);
    const intentos = envio.intentos + 1;
    // Tras una subida ambigua lo primero es verificar (a los 2 min); si no, la espera creciente de siempre.
    const espera = ambigua ? ESPERA_VERIFICACION[0] : esperaEmision(intentos);
    await prisma.envio.update({ where: { id: envio.id }, data: { intentos, proximoIntento: new Date(ahora.getTime() + espera * 1000) } });
    await avisarSiLlevaMucho(envio.creadoEl, e.message);
    await reintentar(espera, `SII sin respuesta (intento ${intentos}): ${e.message}`);
  }
}

/**
 * ¿Pudo el SII haber recibido el envío aunque el intento haya fallado? No cuando contestó con un
 * veredicto explícito (STATUS 1, 2, 3, 5, 6, 7, 8, 9 de envio.pdf 2.1) ni cuando rechazó la
 * petición con HTTP 4xx. Sí en todo lo demás: sin respuesta, respuesta cortada o ilegible, 5xx,
 * recibido sin TRACKID.
 */
export function subidaPudoLlegar(e: ErrorSii): boolean {
  if (['1', '2', '3', '5', '6', '7', '8', '9'].includes(e.codigo)) return false;
  if (/^HTTP_4\d\d$/.test(e.codigo)) return false;
  return true;
}
