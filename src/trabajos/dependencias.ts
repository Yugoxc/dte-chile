import type { Ambiente } from '../sii/ambientes';
import type { Certificado } from '../sii/certificado';
import type { ResultadoDte, ResultadoEnvio } from '../sii/estado';
import type { Dependencias } from '../dependencias';
import type { Buzon } from '../correo/buzon';
import type { EnviarCorreo } from '../correo/graph';
import type { EventoDocumentoRecibido } from '../notificaciones/webhooks';
import { obtenerToken, invalidarToken } from '../sii/autenticacion';
import { subirEnvio } from '../sii/envio';
import { descargarDirectorio } from '../sii/directorio';
import { consultarDte, consultarEnvio } from '../sii/estado';
import { consultarFechaRecepcion, listarEventos, registrarAccion } from '../sii/reclamos';
import type { AccionSii, DocumentoSii, EventoSii, ResultadoAccion } from '../sii/reclamos';

/** Todo lo que el worker necesita del SII, como interfaz para poder simularlo en pruebas. */
export interface ClienteSii {
  obtenerToken(a: Ambiente, cert: Certificado): Promise<string>;
  invalidarToken(a: Ambiente, rutTitular: string): void;
  subirEnvio(a: Ambiente, token: string, rutEnvia: string, rutEmpresa: string, xml: Buffer): Promise<string>;
  /** Archivo de contribuyentes autorizados con su correo de intercambio, ya decodificado. */
  descargarDirectorio(a: Ambiente, token: string): Promise<string>;
  consultarEnvio(a: Ambiente, token: string, rutEmpresa: string, trackId: string): Promise<ResultadoEnvio>;
  consultarDte(
    a: Ambiente,
    token: string,
    datos: { rutConsultante: string; rutEmisor: string; rutReceptor: string; tipo: number; folio: number; fechaEmision: string; montoTotal: number },
  ): Promise<ResultadoDte>;
  /** Acepta, reclama o da recibo de un DTE recibido (servicio de aceptación y reclamo del SII). */
  registrarAccion(a: Ambiente, token: string, doc: DocumentoSii, accion: AccionSii): Promise<ResultadoAccion>;
  /** Fecha en que el SII recibió el documento (instante real; el SII la informa en hora de Chile), o null si no la tiene. */
  consultarFechaRecepcion(a: Ambiente, token: string, doc: DocumentoSii): Promise<Date | null>;
  /** Historial de acciones registradas sobre el documento. */
  listarEventos(a: Ambiente, token: string, doc: DocumentoSii): Promise<EventoSii[]>;
}

export const clienteSiiReal: ClienteSii = {
  obtenerToken: (a, cert) => obtenerToken(a, cert),
  invalidarToken,
  subirEnvio: (a, t, e, c, xml) => subirEnvio(a, t, e, c, xml),
  descargarDirectorio: (a, t) => descargarDirectorio(a, t),
  consultarEnvio: (a, t, r, id) => consultarEnvio(a, t, r, id),
  consultarDte: (a, t, d) => consultarDte(a, t, d),
  registrarAccion: (a, t, d, accion) => registrarAccion(a, t, d, accion),
  consultarFechaRecepcion: (a, t, d) => consultarFechaRecepcion(a, t, d),
  listarEventos: (a, t, d) => listarEventos(a, t, d),
};

/** Avisa a quien llamó (webhook) que el documento cambió de estado. */
export type NotificarEstado = (documentoId: string) => Promise<void>;
/** Con el documento aceptado: genera el PDF, lo guarda y manda los correos. */
export type Entregar = (documentoId: string) => Promise<void>;

/** Avisa por webhook a los servicios de la empresa que llegó un DTE de un proveedor. */
export type NotificarRecibido = (empresaRut: string, evento: EventoDocumentoRecibido) => Promise<void>;

export interface DependenciasWorker extends Dependencias {
  clienteSii: ClienteSii;
  notificarEstado: NotificarEstado;
  entregar: Entregar;
  notificarRecibido: NotificarRecibido;
  /** Buzón de recepción; sin GRAPH_* no hay (el trabajo `leer-buzon` no hace nada). */
  buzon?: Buzon;
  /** Para mandar los acuses de recibo; sin GRAPH_* tampoco hay. */
  enviarCorreo?: EnviarCorreo;
  /** Piso de la PRIMERA lectura del buzón (BUZON_DESDE o el arranque del worker); solo vale mientras no haya correos revisados: después manda el último. */
  buzonDesde?: Date;
}
