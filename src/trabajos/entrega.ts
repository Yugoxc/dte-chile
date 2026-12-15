import type { Dependencias } from '../dependencias';
import { CORREO_PRUEBAS_POR_DEFECTO } from '../config';
import type { EnviarCorreo } from '../correo/graph';
import { secretoDeWebhook } from '../auth/servicios';
import { notificar } from '../notificaciones/webhooks';
import type { OpcionesHttp } from '../sii/soap';
import { claveEmitido } from '../emision/claves';
import { generarPdf } from '../pdf/documento';
import { aIso88591, desdeIso88591 } from '../sii/codificacion';
import { certificadoDeEmpresa } from '../emision/certificados';
import { correoIntercambioDe } from '../sii/directorio';
import { armarEnvio, leerEnvioPropio } from '../sii/envio';
import { normalizarRut } from '../rut';
import { alertarUnaVez } from './alertas-documento';
import type { Entregar, NotificarEstado } from './dependencias';

const NOMBRES: Record<number, string> = {
  33: 'Factura electrónica',
  34: 'Factura no afecta o exenta electrónica',
  46: 'Factura de compra electrónica',
  56: 'Nota de débito electrónica',
  61: 'Nota de crédito electrónica',
};
const escapar = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Con el documento aceptado: genera el PDF una sola vez (queda en el almacén) y lo entrega por dos canales.
 *
 *  - Intercambio (oficial): un EnvioDTE nuevo, dirigido al receptor y con el MISMO DTE firmado, al correo de
 *    intercambio que el receptor tiene registrado en el SII (directorio sincronizado a diario). Es el que
 *    su sistema de facturación sabe leer. Si el receptor no figura en el directorio no se manda XML de
 *    intercambio: se anota en `detalleEstado` para que se vea.
 *  - Contacto: PDF + XML al `correoContacto` que dio quien pidió el documento, como siempre.
 *
 * En CERTIFICACIÓN nada de esto sale a un tercero: el directorio de maullin lista casillas de empresas reales y un
 * documento de prueba (NroResol 0) les llegaría como si fuera suyo. Ambos correos van a `correoPruebas` (CORREO_PRUEBAS),
 * con el mismo contenido (así se sigue probando todo el circuito), y queda anotado en `detalleEstado`.
 *
 * El de intercambio va primero y deja `intercambioEnviadoEl` apenas sale: si después falla el de contacto, el
 * reintento de la entrega no se lo vuelve a mandar al receptor. Si el sobre de intercambio no se puede armar,
 * se avisa y el correo de contacto sale igual.
 */
export function crearEntregar(
  deps: Pick<Dependencias, 'prisma' | 'almacen' | 'llaveMaestra' | 'reloj' | 'alertar'>,
  enviarCorreo: EnviarCorreo | undefined,
  correoPruebas: string = CORREO_PRUEBAS_POR_DEFECTO,
): Entregar {
  return async (documentoId) => {
    const doc = await deps.prisma.documento.findUniqueOrThrow({ where: { id: documentoId }, include: { empresa: true } });
    if (!doc.xmlClave || doc.folio === null) throw new Error('el documento no tiene XML ni folio');
    const xmlBytes = await deps.almacen.leer(doc.xmlClave);
    if (!xmlBytes) throw new Error(`no se encontró el XML ${doc.xmlClave} en el almacén`);

    let pdf = doc.pdfClave ? await deps.almacen.leer(doc.pdfClave) : null;
    if (!pdf) {
      pdf = await generarPdf(desdeIso88591(xmlBytes), doc.empresa);
      const clave = claveEmitido(doc.empresa.rut, doc.ambiente, doc.tipo, doc.folio!, 'pdf');
      await deps.almacen.guardar(clave, pdf, 'application/pdf');
      await deps.prisma.documento.update({ where: { id: doc.id }, data: { pdfClave: clave } });
    }

    const receptor = (doc.solicitud as { receptor?: { correoContacto?: string; razonSocial?: string } }).receptor;
    const enCertificacion = doc.ambiente === 'certificacion';
    // El del documento, no el de la empresa: un documento de certificación se entrega según el directorio de certificación.
    const correoOficial = await correoIntercambioDe(deps.prisma, doc.ambiente, doc.receptorRut);
    if (!correoOficial) await anotarDetalle(deps.prisma, doc.id, `Sin XML de intercambio: el receptor ${doc.receptorRut} no figura en el directorio de contribuyentes autorizados del SII.`);
    // Certificación: los destinos reales se cambian por la casilla de pruebas (solo donde habría habido envío).
    const correoIntercambio = correoOficial && enCertificacion ? correoPruebas : correoOficial;
    const para = receptor?.correoContacto && enCertificacion ? correoPruebas : receptor?.correoContacto;
    if (enCertificacion && (correoOficial || receptor?.correoContacto)) {
      await anotarDetalle(deps.prisma, doc.id, `Certificación: el intercambio y el correo de contacto se mandaron a ${correoPruebas} en vez de al receptor y su contacto.`);
    }

    // Sin ningún destinatario no hay nada que enviar; el PDF queda disponible por la API.
    if (!correoIntercambio && !para) return;
    if (!enviarCorreo) throw new Error('el correo no está configurado (GRAPH_*): no se envió al receptor');
    const nombre = `${NOMBRES[doc.tipo] ?? 'Documento tributario'} N° ${doc.folio}`;

    // Con la marca puesta el envío oficial ya salió en un intento anterior (falló después el correo de contacto): no se repite.
    if (correoIntercambio && !doc.intercambioEnviadoEl) {
      // Armarlo es determinista: si falla (XML guardado raro, certificado ilegible) repetirlo no lo arregla, y el correo de
      // contacto de la etapa 1 no puede depender de este paso nuevo. Se avisa una vez, se anota y se sigue. Enviar NO va
      // dentro de este try: un fallo de Graph sí debe reintentarse.
      let adjunto: Buffer | null = null;
      try {
        const original = leerEnvioPropio(desdeIso88591(xmlBytes));
        const cert = certificadoDeEmpresa(doc.empresa, deps.llaveMaestra);
        adjunto = aIso88591(
          armarEnvio(
            original.dtes,
            // La resolución es la del envío original: así el de intercambio dice lo mismo que el que recibió el SII.
            { rutEmisor: doc.empresa.rut, rutEnvia: cert.rutTitular, rutReceptor: normalizarRut(doc.receptorRut), fechaResolucion: original.fechaResolucion, numeroResolucion: original.numeroResolucion },
            cert,
            deps.reloj(),
          ),
        );
      } catch (e) {
        const motivo = e instanceof Error ? e.message : 'error';
        await alertarUnaVez(deps, doc.id, 'intercambio_no_armado', 'No se pudo armar el XML de intercambio', `Documento ${doc.id} (folio ${doc.folio}): ${motivo}. Se envió solo el correo de contacto; el XML de intercambio hay que mandarlo a ${enCertificacion ? correoPruebas : correoOficial} a mano.`);
        await anotarDetalle(deps.prisma, doc.id, `Sin XML de intercambio: no se pudo armar (${motivo.slice(0, 200)}).`);
      }
      if (adjunto) {
        await enviarCorreo({
          para: [correoIntercambio],
          asunto: `Envío de DTE: ${nombre} de ${doc.empresa.razonSocial}`,
          html: `<p>Se adjunta el EnvioDTE (${escapar(nombre.toLowerCase())}) emitido por ${escapar(doc.empresa.razonSocial)}, RUT ${doc.empresa.rut}, para su recepción por intercambio de información electrónica.</p>`,
          adjuntos: [{ nombre: `EnvioDTE-${doc.tipo}-${doc.folio}.xml`, tipo: 'application/xml', contenido: adjunto }],
        });
        await deps.prisma.documento.update({ where: { id: doc.id }, data: { intercambioEnviadoEl: deps.reloj() } });
      }
    }

    if (para) {
      await enviarCorreo({
        para: [para],
        asunto: `${nombre} de ${doc.empresa.razonSocial}`,
        html: `<p>Estimados ${escapar(receptor?.razonSocial ?? '')}:</p><p>Adjuntamos la ${escapar(nombre.toLowerCase())} emitida por ${escapar(doc.empresa.razonSocial)} (RUT ${doc.empresa.rut}), en formato PDF y el archivo XML del documento tributario electrónico.</p>`,
        adjuntos: [
          { nombre: `${doc.tipo}-${doc.folio}.pdf`, tipo: 'application/pdf', contenido: pdf },
          { nombre: `${doc.tipo}-${doc.folio}.xml`, tipo: 'application/xml', contenido: xmlBytes },
        ],
      });
    }
  };
}

/** Añade una nota a `detalleEstado` (separada con « | »); si ya estaba (un reintento) no la repite. */
async function anotarDetalle(prisma: Dependencias['prisma'], documentoId: string, nota: string): Promise<void> {
  const actual = (await prisma.documento.findUniqueOrThrow({ where: { id: documentoId }, select: { detalleEstado: true } })).detalleEstado;
  if (actual?.includes(nota)) return;
  await prisma.documento.update({ where: { id: documentoId }, data: { detalleEstado: actual ? `${actual} | ${nota}` : nota } });
}

/** Avisa por webhook al servicio que pidió el documento. Si falla, alerta: el servicio igual puede consultar la API. */
export function crearNotificarEstado(deps: Pick<Dependencias, 'prisma' | 'alertar' | 'llaveMaestra'>, opts: OpcionesHttp & { dormir?: (ms: number) => Promise<void> } = {}): NotificarEstado {
  return async (documentoId) => {
    const doc = await deps.prisma.documento.findUnique({ where: { id: documentoId }, include: { servicio: true } });
    if (!doc) return;
    try {
      // El secreto está cifrado en la base: se abre solo para firmar este envío.
      await notificar({ webhookUrl: doc.servicio.webhookUrl, webhookSecreto: secretoDeWebhook(doc.servicio, deps.llaveMaestra) }, { tipo: 'documento_actualizado', documentoId: doc.id, estado: doc.estado, ...(doc.folio !== null ? { folio: doc.folio } : {}) }, opts);
    } catch (e) {
      await deps.alertar('Webhook sin respuesta', `Servicio ${doc.servicio.nombre}, documento ${doc.id}: ${e instanceof Error ? e.message : 'error'}`);
    }
  };
}
