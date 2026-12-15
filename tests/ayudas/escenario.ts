import { crearServicio } from '../../src/auth/servicios';
import type { Documento } from '../../src/generated/prisma/client';
import { cargarEmpresa, datosEmpresa } from '../../src/empresas';
import { cargarCaf } from '../../src/emision/folios';
import { ErrorSii } from '../../src/sii/errores';
import type { ResultadoDte, ResultadoEnvio } from '../../src/sii/estado';
import type { AccionSii, DocumentoSii, EventoSii, ResultadoAccion } from '../../src/sii/reclamos';
import type { ClienteSii, DependenciasWorker } from '../../src/trabajos/dependencias';
import { crearCafDePrueba } from './caf-de-prueba';
import { depsDePrueba } from './deps';
import { crearPfxDePrueba } from './pfx-de-prueba';

export const RUT = '76222222-1';

/** SII simulado: cada método toma el siguiente comportamiento de su guion o usa el valor por defecto. */
export class SiiFalso implements ClienteSii {
  subidas: Buffer[] = [];
  consultasDte = 0;
  tokensInvalidados = 0;
  guionSubida: (string | Error)[] = [];
  guionEnvio: (ResultadoEnvio | Error)[] = [];
  guionDte: (ResultadoDte | Error)[] = [];
  trackSiguiente = 1000;
  /** Archivo del directorio que «baja» el SII falso (o el error que da); `descargasDirectorio` cuenta las bajadas. */
  directorio: string | Error = '';
  descargasDirectorio = 0;
  /** Pisa `directorio` para un ambiente (el directorio de certificación y el de producción son archivos distintos). */
  directorioPorAmbiente: Record<string, string | Error> = {};
  /** Ambiente de cada llamada al SII (token, subida y consultas): para comprobar que cada documento va a su host. */
  ambientes: string[] = [];
  /** Acciones de aceptación/reclamo pedidas al SII falso y el guion de sus resultados (por defecto: registrada). */
  acciones: { doc: DocumentoSii; accion: AccionSii }[] = [];
  guionAccion: (ResultadoAccion | Error)[] = [];
  /** Fecha de recepción que informa el SII falso (null: no la tiene) o el error que da. */
  fechaRecepcion: Date | null | Error = null;
  /** Historial de eventos que informa el SII falso o el error que da. */
  eventos: EventoSii[] | Error = [];
  /** Respuestas puntuales (se consumen en orden) antes de caer en `fechaRecepcion` / `eventos`: p. ej. un token vencido y luego lo normal. */
  guionFecha: (Date | null | Error)[] = [];
  guionEventos: (EventoSii[] | Error)[] = [];

  async obtenerToken(ambiente: string) {
    this.ambientes.push(ambiente);
    return 'token-falso';
  }
  invalidarToken() {
    this.tokensInvalidados++;
  }
  async subirEnvio(ambiente: string, _t: string, _e: string, _c: string, xml: Buffer) {
    this.ambientes.push(ambiente);
    this.subidas.push(xml);
    const paso = this.guionSubida.shift();
    if (paso instanceof Error) throw paso;
    return paso ?? String(this.trackSiguiente++);
  }
  async descargarDirectorio(ambiente: string) {
    this.ambientes.push(ambiente);
    this.descargasDirectorio++;
    const archivo = this.directorioPorAmbiente[ambiente] ?? this.directorio;
    if (archivo instanceof Error) throw archivo;
    return archivo;
  }
  async consultarEnvio(ambiente: string) {
    this.ambientes.push(ambiente);
    const paso = this.guionEnvio.shift();
    if (paso instanceof Error) throw paso;
    return paso ?? ({ estado: 'aceptado', detalle: 'envío procesado' } as ResultadoEnvio);
  }
  async consultarDte(ambiente: string) {
    this.ambientes.push(ambiente);
    this.consultasDte++;
    const paso = this.guionDte.shift();
    if (paso instanceof Error) throw paso;
    return paso ?? { codigo: 'FAU', glosa: 'Documento No Recibido por el SII' };
  }
  async registrarAccion(ambiente: string, _t: string, doc: DocumentoSii, accion: AccionSii) {
    this.ambientes.push(ambiente);
    this.acciones.push({ doc, accion });
    const paso = this.guionAccion.shift();
    if (paso instanceof Error) throw paso;
    return paso ?? { codigo: 0, descripcion: 'Evento registrado correctamente' };
  }
  async consultarFechaRecepcion(ambiente: string) {
    this.ambientes.push(ambiente);
    const paso = this.guionFecha.length > 0 ? this.guionFecha.shift()! : this.fechaRecepcion;
    if (paso instanceof Error) throw paso;
    return paso;
  }
  async listarEventos(ambiente: string) {
    this.ambientes.push(ambiente);
    const paso = this.guionEventos.length > 0 ? this.guionEventos.shift()! : this.eventos;
    if (paso instanceof Error) throw paso;
    return paso;
  }
}

/** La falla SOAP del registro de reclamos con el token de sesión vencido (fixture reclamo-fault.xml). */
export const tokenVencidoReclamos = () => new ErrorSii('falla SOAP: cl.sii.sdi.diii.registroreclamodte.exception.RegistroReclamoException: Token de sesión inválido', 'SOAP_FAULT', true);
export const caido = () => new ErrorSii('el SII respondió HTTP 503', 'HTTP_503', true);
/** Un timeout: el SII pudo haber recibido el envío aunque no sepamos qué respondió (subida ambigua). */
export const timeout = () => new ErrorSii('sin respuesta del SII al subir: timeout', 'RED', true);
/** El SII o su proxy rechazaron la petición antes de procesarla (HTTP 4xx): no pudo haber llegado. */
export const prohibido = () => new ErrorSii('el SII respondió HTTP 403 al subir', 'HTTP_403', true);

export type EscenarioWorker = Awaited<ReturnType<typeof crearEscenario>>;

/** Empresa con certificado cifrado, servicio, CAF del tipo y un documento en_cola listo para emitir. */
export async function crearEscenario(opts: { venceCertificado?: Date; folios?: [number, number] | null; tipo?: 33 | 34 } = {}) {
  const sii = new SiiFalso();
  const notificados: string[] = [];
  const entregados: string[] = [];
  const base = depsDePrueba();
  const deps = Object.assign(base, {
    clienteSii: sii,
    notificarEstado: async (id: string) => void notificados.push(id),
    entregar: async (id: string) => void entregados.push(id),
    notificarRecibido: async () => {},
  }) as DependenciasWorker & ReturnType<typeof depsDePrueba>;

  const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: opts.venceCertificado ?? new Date('2030-01-01') });
  const empresa = await cargarEmpresa(
    deps.prisma,
    datosEmpresa.parse({
      rut: RUT, razonSocial: 'Empresa de Prueba SpA', giro: 'Servicios de software', acteco: [620100], direccion: 'Av. Providencia 1234',
      comuna: 'Providencia', ciudad: 'Santiago', correoIntercambio: 'dte@ejemplo.cl', resolucionNumero: 0, resolucionFecha: '2026-12-01',
    }),
    pfx,
    clave,
    deps.llaveMaestra,
    // La carga valida contra «ahora»; el reloj de prueba puede estar después del vencimiento a propósito.
    new Date('2026-01-01'),
  );
  const { servicio, token } = await crearServicio(deps.prisma, { nombre: 'erp', empresas: [RUT], webhookUrl: 'http://erp/sii' }, deps.llaveMaestra);
  const tipo = opts.tipo ?? 33;
  const folios = opts.folios === undefined ? ([1, 100] as [number, number]) : opts.folios;
  if (folios) await cargarCaf(deps.prisma, empresa, crearCafDePrueba({ rut: RUT, tipo, desde: folios[0], hasta: folios[1] }), deps.llaveMaestra, 'certificacion', { alertar: deps.alertar, umbral: 0 });

  const documento = await nuevoDocumento(deps, empresa.id, servicio.id, tipo, 'clave-1', 'certificacion');
  return { deps, sii, empresa, servicio, token, documento, notificados, entregados, nuevoDocumento: (clave: string, ambiente = 'certificacion') => nuevoDocumento(deps, empresa.id, servicio.id, tipo, clave, ambiente) };
}

function nuevoDocumento(deps: DependenciasWorker, empresaId: string, servicioId: string, tipo: number, clave: string, ambiente: string): Promise<Documento> {
  const exento = tipo === 34;
  return deps.prisma.documento.create({
    data: {
      empresaId, servicioId, claveIdempotencia: clave, huellaSolicitud: clave, tipo, ambiente, receptorRut: '76123456-0',
      fechaEmision: new Date('2026-12-06'), montoTotal: exento ? 100000 : 119000,
      solicitud: {
        tipo, fechaEmision: '2026-12-06',
        receptor: { rut: '76123456-0', razonSocial: 'Cliente Ñandú SpA', giro: 'Comercio', direccion: 'Calle 1', comuna: 'Ñuñoa', correoContacto: 'pagos@cliente.cl' },
        items: [{ nombre: 'Servicio de desarrollo', cantidad: 1, precioUnitario: 100000, exento }],
      },
    },
  });
}
