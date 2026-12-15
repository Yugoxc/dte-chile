import { ErrorSii } from '../sii/errores';
import { esErrorDeToken } from '../sii/estado';
import { certificadoDeEmpresa } from '../emision/certificados';
import { alertarUnaVez, pasarARevision, registrarFalloInesperado, reiniciarFallosInesperados } from './alertas-documento';
import type { DependenciasWorker } from './dependencias';
import { entregarDocumento } from './entregar';
import { esErrorDeAutenticacion, tokenDelSii } from './token';

// Espera entre consultas de estado (segundos): 1, 2, 5 y 15 min, y luego cada 15.
const ESPERA_SEGUIMIENTO = [60, 120, 300, 900];
// Si a las 24 h el SII sigue «en proceso», alguien tiene que mirarlo.
const UMBRAL_ALERTA_MS = 24 * 60 * 60 * 1000;

export function esperaSeguimiento(consulta: number): number {
  return ESPERA_SEGUIMIENTO[Math.min(Math.max(consulta - 1, 0), ESPERA_SEGUIMIENTO.length - 1)];
}

const fechaIso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Trabajo `seguir`: consulta el estado del envío en el SII hasta que sea final.
 * Se reprograma solo mientras siga «en proceso» o el SII no responda.
 */
export async function seguir(deps: DependenciasWorker, envioId: string): Promise<void> {
  const documentoId = (await deps.prisma.documento.findFirst({ where: { envioId }, select: { id: true } }))?.id;
  try {
    await seguirPaso(deps, envioId);
  } catch (e) {
    // Mismo resguardo que `emitir`: una excepción inesperada no puede repetirse en silencio.
    if (!documentoId) throw e;
    const detenido = await registrarFalloInesperado(deps, 'seguir', documentoId, { envioId }, e, esperaSeguimiento);
    if (!detenido) throw e;
    return;
  }
  if (documentoId) await reiniciarFallosInesperados(deps, documentoId);
}

async function seguirPaso(deps: DependenciasWorker, envioId: string): Promise<void> {
  const { prisma } = deps;
  const ahora = deps.reloj();
  const envio = await prisma.envio.findUnique({ where: { id: envioId }, include: { empresa: true, documentos: true } });
  if (!envio) return;
  const doc = envio.documentos[0];
  if (!doc || doc.estado !== 'enviado') return; // ya terminó (o nunca se subió)
  const empresa = envio.empresa;
  // El del documento, no el de la empresa: un envío de certificación se sigue en maullin aunque la empresa ya esté en producción.
  const ambiente = doc.ambiente as 'certificacion' | 'produccion';

  const reprogramar = async (detalle?: string) => {
    const consulta = envio.intentos + 1;
    await prisma.envio.update({
      where: { id: envio.id },
      data: { intentos: { increment: 1 }, proximoIntento: new Date(ahora.getTime() + esperaSeguimiento(consulta) * 1000) },
    });
    await prisma.documento.update({
      where: { id: doc.id },
      data: { reintentoEl: new Date(ahora.getTime() + esperaSeguimiento(consulta) * 1000), ...(detalle ? { detalleEstado: detalle } : {}) },
    });
    await deps.encolar('seguir', { envioId: envio.id }, { esperaSegundos: esperaSeguimiento(consulta) });
  };

  try {
    const cert = certificadoDeEmpresa(empresa, deps.llaveMaestra);
    const token = await tokenDelSii(deps, ambiente, cert);

    const consultaDte = () =>
      deps.clienteSii.consultarDte(ambiente, token, {
        rutConsultante: cert.rutTitular,
        rutEmisor: empresa.rut,
        rutReceptor: doc.receptorRut,
        tipo: doc.tipo,
        folio: doc.folio!,
        fechaEmision: fechaIso(doc.fechaEmision),
        montoTotal: doc.montoTotal,
      });

    let resultado: { estado: 'en_proceso' | 'aceptado' | 'aceptado_con_reparos' | 'rechazado' | 'revision'; detalle: string };
    if (envio.trackId) {
      resultado = await deps.clienteSii.consultarEnvio(ambiente, token, empresa.rut, envio.trackId);
      if (resultado.estado === 'rechazado') {
        // El resultado del envío solo trae contadores: no distingue un rechazo real de «folio ya
        // recibido» por otro envío del mismo documento (p. ej. una subida ambigua que sí llegó).
        // Antes de dar el rechazo por final se pregunta por el documento mismo. Si esta consulta
        // falla, el error sube y se reprograma: nunca se finaliza a ciegas.
        const r = await consultaDte();
        const otros = envio.trackIds.length > 1 ? ` (trackId del documento: ${envio.trackIds.join(', ')})` : '';
        if (r.codigo === 'DOK') {
          resultado = { estado: 'aceptado', detalle: `el SII ya lo tiene aceptado (otro envío); el envío ${envio.trackId} fue rechazado: ${resultado.detalle}${otros}` };
        } else if (r.codigo === 'DNK') {
          resultado = { estado: 'revision', detalle: `${envio.trackId} rechazado y DNK: ${r.glosa}${otros}` };
        } else if (r.codigo === 'FAU' || r.codigo === 'FNA' || r.codigo === 'EMP') {
          // «No recibido» o «no autorizado»: el rechazo del envío es real y final.
          if (otros) resultado = { ...resultado, detalle: `${resultado.detalle}${otros}` };
        } else {
          // Cualquier otro código (nota que anula o modifica, anulado…) no confirma ni descarta: una persona decide.
          resultado = { estado: 'revision', detalle: `envío ${envio.trackId} rechazado y consulta de DTE ${r.codigo}: ${r.glosa}${otros}` };
        }
      }
    } else {
      // Subida confirmada por consulta de DTE (sin trackId): el estado sale del propio documento.
      const r = await consultaDte();
      resultado = resultadoDeDte(r.codigo, r.glosa);
    }

    if (resultado.estado === 'revision') {
      // DNK (el SII lo recibió pero los datos no coinciden) u otro código que no sabemos
      // interpretar: no es final ni se adivina; una persona decide (docs/operacion.md).
      await pasarARevision(deps, doc, 'revision_dte', 'Documento en revisión', resultado.detalle);
      return;
    }

    if (resultado.estado === 'en_proceso') {
      if (ahora.getTime() - envio.creadoEl.getTime() >= UMBRAL_ALERTA_MS) {
        await alertarUnaVez(deps, doc.id, 'seguimiento_lento', 'Envío sin resolver en el SII', `El documento ${doc.id} (folio ${doc.folio}) sigue «en proceso» después de 24 horas.`);
      }
      return reprogramar(resultado.detalle);
    }

    await prisma.envio.update({ where: { id: envio.id }, data: { estado: resultado.estado, respuesta: { estado: resultado.estado, detalle: resultado.detalle } } });
    await prisma.documento.update({ where: { id: doc.id }, data: { estado: resultado.estado, detalleEstado: resultado.detalle, reintentoEl: null } });

    if (resultado.estado === 'rechazado' || resultado.estado === 'aceptado_con_reparos') {
      // Un rechazo o un reparo nunca pasa en silencio.
      await deps.alertar(
        resultado.estado === 'rechazado' ? 'Documento rechazado por el SII' : 'Documento aceptado con reparos',
        `Documento ${doc.id} (tipo ${doc.tipo}, folio ${doc.folio}): ${resultado.detalle}`,
      );
    }
    if (resultado.estado === 'aceptado' || resultado.estado === 'aceptado_con_reparos') {
      // PDF y correo al receptor. Un fallo acá no cambia el estado tributario: el documento ya está
      // aceptado; `entregarDocumento` avisa y lo reintenta en un trabajo propio con espera.
      await entregarDocumento(deps, doc.id);
    }
    await deps.notificarEstado(doc.id);
  } catch (e) {
    if (e instanceof ErrorSii) {
      if (esErrorDeToken(e)) {
        const cert = certificadoDeEmpresa(empresa, deps.llaveMaestra);
        deps.clienteSii.invalidarToken(ambiente, cert.rutTitular);
      }
      if (e.reintentable) {
        if (esErrorDeAutenticacion(e)) await alertarUnaVez(deps, doc.id, 'autenticacion', 'No se pudo autenticar con el SII', `Documento ${doc.id} (folio ${doc.folio}): ${e.message}. Se reintenta solo; revisar el certificado y los permisos en el SII.`);
        if (ahora.getTime() - envio.creadoEl.getTime() >= UMBRAL_ALERTA_MS) {
          await alertarUnaVez(deps, doc.id, 'seguimiento_lento', 'Envío sin resolver en el SII', `El documento ${doc.id} (folio ${doc.folio}) lleva más de 24 horas sin poder consultarse: ${e.message}`);
        }
        return reprogramar(`consulta al SII falló: ${e.message}`);
      }
      // Estado que no entendemos: no se adivina. Alerta inmediata y revisión; nada de seguir
      // consultando cada hora para siempre.
      await pasarARevision(deps, doc, 'estado_desconocido', 'Documento en revisión: estado del SII no reconocido', e.message);
      return;
    }
    throw e;
  }
}

/** Traduce el código de «estado de DTE» (estado_dte.pdf, 3.3) al resultado del seguimiento. */
function resultadoDeDte(codigo: string, glosa: string): { estado: 'en_proceso' | 'aceptado' | 'rechazado' | 'revision'; detalle: string } {
  const detalle = `${codigo}: ${glosa}`;
  if (codigo === 'DOK') return { estado: 'aceptado', detalle: glosa };
  if (codigo === 'FNA' || codigo === 'EMP') return { estado: 'rechazado', detalle };
  if (codigo === 'FAU') return { estado: 'en_proceso', detalle };
  // DNK, FAN y los códigos de notas que modifican o anulan (TMD, TMC, MMD, MMC, AND, ANC) no
  // son un estado normal para un documento recién subido: que lo mire una persona.
  return { estado: 'revision', detalle };
}
