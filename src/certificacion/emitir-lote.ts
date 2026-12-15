import { createHash } from 'node:crypto';
import { crearServicio } from '../auth/servicios';
import type { Documento, Empresa } from '../generated/prisma/client';
import { certificadoDeEmpresa } from '../emision/certificados';
import { claveLote } from '../emision/claves';
import { ErrorEntrada } from '../emision/errores';
import { ErrorFolios, abrirCaf, foliosDisponibles, reservarFolio } from '../emision/folios';
import { calcularTotales, esAnulacionDeDocumento, retieneIvaTotal, totalCeroAdmitido } from '../emision/montos';
import { entradaDeSolicitud, esquemaSolicitud, huellaDeSolicitud, type Solicitud } from '../emision/solicitud';
import { fechaChile, validarEntrada } from '../emision/validacion';
import { normalizarRut, rutValido } from '../rut';
import { diasParaVencer } from '../sii/certificado';
import { aIso88591 } from '../sii/codificacion';
import { armarDte, type EntradaDocumento } from '../sii/dte';
import { armarEnvio } from '../sii/envio';
import { ErrorSii } from '../sii/errores';
import { esErrorDeToken } from '../sii/estado';
import type { DependenciasWorker } from '../trabajos/dependencias';
import { subidaPudoLlegar } from '../trabajos/emitir';
import { tokenDelSii } from '../trabajos/token';
import { atencionDe, leerSetConAdvertencias, type CasoSet, type OpcionesSet } from './set';

/**
 * Servicio interno dueño de los documentos de certificación. El barrido del worker (`recogerPendientes`) lo salta:
 * el flujo normal sube cada documento en su propio sobre y sigue solo `envio.documentos[0]`, y la certificación
 * exige el set completo en UN solo envío.
 */
export const SERVICIO_CERTIFICACION = 'certificacion';

/** Algo impide emitir o consultar el lote (ambiente, folios, datos, conflicto); el mensaje dice qué hacer. */
export class ErrorLote extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorLote';
  }
}

export interface EntradaLote {
  /** Identificador del caso dentro del lote; es el que usa `referenciaCaso` de las notas. */
  caso: string;
  entrada: EntradaDocumento;
  /** Caso del mismo lote al que apunta una nota: se reemplaza por el folio real que ese caso recibió. */
  referenciaCaso?: string;
}

export interface OpcionesLote {
  /** Identifica el lote (número de atención del set, o `sim-<huella>` de la simulación): clave de reanudación. */
  setId: string;
  /** Subir de nuevo aunque una subida anterior pudo haber llegado al SII (el operador ya lo verificó). */
  resubir?: boolean;
  /**
   * trackId que el operador vio en el sitio del SII para un envío cuya subida quedó ambigua (el SII lo recibió pero
   * no supimos la respuesta). Se anota en el envío sin subir nada, para poder consultarlo con `estado`.
   */
  trackId?: string;
}

export type DependenciasLote = Pick<DependenciasWorker, 'prisma' | 'reloj' | 'llaveMaestra' | 'alertar' | 'almacen' | 'clienteSii'>;

export interface ResultadoLote {
  trackId: string;
  /** El envío ya estaba subido de antes: no se reservó, firmó ni subió nada. */
  yaEnviado: boolean;
  documentos: { caso: string; tipo: number; folio: number; documentoId: string }[];
}

const AMBIENTE = 'certificacion' as const;
const fechaIso = (d: Date) => d.toISOString().slice(0, 10);

/** Clave de idempotencia del caso: `cert-<setId>-<caso>`; en un set el caso ya empieza con el número de atención. */
export function claveCaso(setId: string, caso: string): string {
  return caso.startsWith(`${setId}-`) ? `cert-${caso}` : `cert-${setId}-${caso}`;
}

/** Las herramientas de certificación jamás tocan una empresa que ya emite en producción. */
export function exigirCertificacion(empresa: Pick<Empresa, 'ambiente' | 'rut'>): void {
  if (empresa.ambiente !== AMBIENTE) {
    throw new ErrorLote(`la empresa ${empresa.rut} está en ${empresa.ambiente}: la herramienta de certificación solo corre con la empresa en certificacion`);
  }
}

/** Casos de un set → entradas del lote. Un archivo con varios sets (varios números de atención) pide elegir uno. */
export function entradasDeSet(casos: CasoSet[], atencion?: string): { setId: string; entradas: EntradaLote[] } {
  const atenciones = [...new Set(casos.map((c) => atencionDe(c.numero)))];
  if (atenciones.length === 0) throw new ErrorLote('el archivo no trae ningún caso de documentos que podamos emitir (33, 34, 46, 56, 61)');
  let setId = atencion;
  if (setId === undefined) {
    // Cada número de atención es un set distinto que el SII espera por separado: no se mezclan sin que se pida.
    if (atenciones.length > 1) throw new ErrorLote(`el archivo trae varios sets (atención ${atenciones.join(', ')}): indicar cuál con --atencion <n>`);
    setId = atenciones[0];
  }
  const propios = casos.filter((c) => atencionDe(c.numero) === setId);
  if (propios.length === 0) throw new ErrorLote(`el archivo no tiene casos de la atención ${setId} (hay: ${atenciones.join(', ')})`);
  return { setId, entradas: propios.map((c) => ({ caso: c.numero, entrada: c.entrada, ...(c.referenciaCaso ? { referenciaCaso: c.referenciaCaso } : {}) })) };
}

export interface OpcionesPrepararSet {
  receptor?: OpcionesSet['receptor'];
  /** Fecha de emisión pedida a mano (AAAA-MM-DD). Manda sobre la de un lote ya emitido. */
  fecha?: string;
  atencion?: string;
  /** Segundo intento tras un rechazo del SII: otro identificador de lote, con folios nuevos. */
  intento?: number;
}

/**
 * Lee el texto del set y arma el lote. La fecha de emisión no viene en el archivo: es la de hoy en Chile, EXCEPTO si
 * los documentos de ese set ya existen, que conservan la suya. Sin esto, repetir el comando otro día cambiaría la
 * huella de cada caso y un reintento (que debía informar el trackId) saldría como conflicto.
 */
export async function prepararSet(
  deps: Pick<DependenciasLote, 'prisma' | 'reloj'>,
  empresa: Pick<Empresa, 'id'>,
  texto: string,
  opciones: OpcionesPrepararSet = {},
): Promise<{ setId: string; entradas: EntradaLote[]; advertencias: string[]; fechaEmision: string; fechaReutilizada: boolean }> {
  if (opciones.intento !== undefined && !(Number.isInteger(opciones.intento) && opciones.intento >= 1)) throw new ErrorLote('--intento debe ser un entero desde 1');
  const leer = (fechaEmision: string) => {
    const { casos, advertencias } = leerSetConAdvertencias(texto, { fechaEmision, receptor: opciones.receptor });
    const lote = entradasDeSet(casos, opciones.atencion);
    const setId = opciones.intento && opciones.intento > 1 ? `${lote.setId}-i${opciones.intento}` : lote.setId;
    return { ...lote, setId, advertencias };
  };
  const hoy = opciones.fecha ?? fechaChile(deps.reloj());
  let lote = leer(hoy);
  if (opciones.fecha) return { ...lote, fechaEmision: hoy, fechaReutilizada: false };
  const previo = await deps.prisma.documento.findFirst({
    where: { empresaId: empresa.id, claveIdempotencia: { in: lote.entradas.map((e) => claveCaso(lote.setId, e.caso)) }, servicio: { nombre: SERVICIO_CERTIFICACION } },
    orderBy: { creadoEl: 'asc' },
  });
  const guardada = previo ? fechaIso(previo.fechaEmision) : null;
  if (guardada && guardada !== hoy) {
    lote = leer(guardada);
    return { ...lote, fechaEmision: guardada, fechaReutilizada: true };
  }
  return { ...lote, fechaEmision: hoy, fechaReutilizada: false };
}

/** Lista JSON de `EntradaDocumento` de la simulación: entre 10 y 100 documentos. */
export function entradasDeSimulacion(json: unknown): { setId: string; entradas: EntradaLote[] } {
  if (!Array.isArray(json)) throw new ErrorLote('la simulación debe ser una lista JSON de documentos (el mismo cuerpo que la API de emisión)');
  if (json.length < 10) throw new ErrorLote(`la simulación necesita al menos 10 documentos (trae ${json.length})`);
  if (json.length > 100) throw new ErrorLote(`la simulación admite como máximo 100 documentos (trae ${json.length})`);
  const entradas: EntradaDocumento[] = json.map((x, i) => {
    const r = esquemaSolicitud.safeParse(x);
    if (!r.success) throw new ErrorLote(`documento ${i + 1} de la simulación: ${r.error.issues.map((m) => `${m.path.join('.') || 'cuerpo'}: ${m.message}`).join('; ')}`);
    const e = entradaDeSolicitud(r.data);
    if (rutValido(e.receptor.rut)) e.receptor.rut = normalizarRut(e.receptor.rut);
    return e;
  });
  // La huella del contenido hace estable el setId: repetir el mismo archivo reanuda el mismo lote.
  const huella = createHash('sha256').update(JSON.stringify(entradas)).digest('hex').slice(0, 12);
  const setId = `sim-${huella}`;
  return { setId, entradas: entradas.map((entrada, i) => ({ caso: String(i + 1), entrada })) };
}

/** Obtiene (o crea sin mostrar token: nadie llama a la API con él) el servicio de certificación. */
async function servicioDeCertificacion(deps: DependenciasLote, rut: string) {
  const { prisma } = deps;
  const existente = await prisma.servicio.findUnique({ where: { nombre: SERVICIO_CERTIFICACION } });
  if (existente) {
    if (existente.empresas.includes(rut)) return existente;
    return prisma.servicio.update({ where: { id: existente.id }, data: { empresas: { push: rut } } });
  }
  // El token se descarta: es un servicio interno, sin webhook, que solo existe para ser dueño de los documentos.
  return (await crearServicio(prisma, { nombre: SERVICIO_CERTIFICACION, empresas: [rut] }, deps.llaveMaestra)).servicio;
}

const huellaDeEntrada = (e: EntradaLote, rut: string) => huellaDeSolicitud({ ...e.entrada, ...(e.referenciaCaso ? { referenciaCaso: e.referenciaCaso } : {}) } as unknown as Solicitud, rut);

/**
 * Emite todo un lote (set de pruebas o simulación) en UN solo EnvioDTE. Cada paso se puede repetir sin efectos:
 * documentos y folios se reutilizan por su clave de idempotencia, el XML guardado no se vuelve a firmar y un envío
 * con trackId no se sube de nuevo.
 */
export async function emitirLote(deps: DependenciasLote, empresaEntrada: Pick<Empresa, 'id'>, entradas: EntradaLote[], opciones: OpcionesLote): Promise<ResultadoLote> {
  const { prisma } = deps;
  const { setId } = opciones;
  // Se relee: la empresa que llega puede estar desactualizada y de esto depende que no se toque producción.
  const empresa = await prisma.empresa.findUniqueOrThrow({ where: { id: empresaEntrada.id } });
  exigirCertificacion(empresa);
  if (!/^[A-Za-z0-9._-]+$/.test(setId)) throw new ErrorLote('el identificador del lote solo admite letras, números, punto, guion y guion bajo');
  if (entradas.length === 0) throw new ErrorLote('el lote no tiene documentos');
  const ahora = deps.reloj();

  // ── 1. Casos únicos ──
  const casos = new Map<string, EntradaLote>();
  for (const e of entradas) {
    if (casos.has(e.caso)) throw new ErrorLote(`el caso ${e.caso} está repetido en el lote`);
    casos.set(e.caso, e);
  }
  // ── 2. Documentos que ya existen: misma clave con otro contenido es un conflicto ──
  const servicioPrevio = await prisma.servicio.findUnique({ where: { nombre: SERVICIO_CERTIFICACION } });
  const previos = servicioPrevio
    ? await prisma.documento.findMany({ where: { servicioId: servicioPrevio.id, empresaId: empresa.id, claveIdempotencia: { in: entradas.map((e) => claveCaso(setId, e.caso)) } } })
    : [];
  const previoDe = new Map(previos.map((d) => [d.claveIdempotencia, d]));
  const huellas = new Map(entradas.map((e) => [e.caso, huellaDeEntrada(e, empresa.rut)]));
  for (const e of entradas) {
    const p = previoDe.get(claveCaso(setId, e.caso));
    if (p && p.huellaSolicitud !== huellas.get(e.caso)) {
      throw new ErrorLote(
        `caso ${e.caso}: la clave ${p.claveIdempotencia} ya existe con otro contenido (lo habitual: otra fecha de emisión, usar --fecha, u otro --receptor); no se emite nada. ` +
          'Si el SII rechazó el set y hay que mandar uno corregido, repetir con --intento <n> (usa folios nuevos)',
      );
    }
  }

  // Un lote ya subido se informa tal cual, ANTES de las validaciones que dependen del reloj (fechas de hasta 60 días
  // atrás, vencimiento del certificado): repetir el comando debe poder informar el trackId aunque haya pasado el tiempo.
  if (entradas.every((e) => previoDe.get(claveCaso(setId, e.caso))?.envioId)) {
    const envios = await prisma.envio.findMany({ where: { id: { in: [...new Set(entradas.map((e) => previoDe.get(claveCaso(setId, e.caso))!.envioId!))] } } });
    if (envios.length === 1 && envios[0].trackId) {
      return {
        trackId: envios[0].trackId,
        yaEnviado: true,
        documentos: entradas.map((e) => {
          const d = previoDe.get(claveCaso(setId, e.caso))!;
          return { caso: e.caso, tipo: d.tipo, folio: d.folio!, documentoId: d.id };
        }),
      };
    }
  }

  // ── 2b. Datos válidos hoy, sin tocar la base: certificado vigente y cada caso con sus reglas ──
  const cert = certificadoDeEmpresa(empresa, deps.llaveMaestra);
  if (diasParaVencer(cert, ahora) < 0 || empresa.certificadoVenceEl <= ahora) throw new ErrorLote('el certificado de la empresa está vencido: renovarlo y cargarlo de nuevo');
  const problemas: string[] = [];
  const montos = new Map<string, number>();
  // Una nota que solo corrige texto no lleva montos (total 0), y la nota que ANULA un documento de total 0 también
  // suma 0 (el SII acepta esa anulación en certificación, p. ej. la ND que anula la NC «corrige giro»). Es lo único que
  // abre el total cero: el base debe ser del lote y haber dado 0; una anulación de un base con monto que quede en 0
  // sigue siendo error. Se resuelve de forma recursiva (anular una anulación de total 0).
  const entradaDe = new Map(entradas.map((e) => [e.caso, e]));
  const opcionesDe = new Map<string, { permitirTotalCero: true; anulaDocumentoSinMonto: boolean }>();
  const totalDe = (caso: string, visitando: Set<string> = new Set()): number | null => {
    if (montos.has(caso)) return montos.get(caso)!;
    const e = entradaDe.get(caso);
    if (!e || visitando.has(caso)) return null;
    visitando.add(caso);
    const base = e.referenciaCaso !== undefined && esAnulacionDeDocumento(e.entrada.tipo, e.entrada.referencias) ? totalDe(e.referenciaCaso, visitando) : null;
    const opciones = { permitirTotalCero: true as const, anulaDocumentoSinMonto: base === 0 };
    opcionesDe.set(caso, opciones);
    try {
      const total = calcularTotales(e.entrada.tipo, e.entrada.items, e.entrada.descuentoGlobal, {
        permitirTotalCero: totalCeroAdmitido(e.entrada.tipo, e.entrada.referencias, opciones),
        retencionIvaTotal: retieneIvaTotal(e.entrada.tipo, e.entrada.referencias, e.entrada.retencionIvaTotal),
      }).montoTotal;
      montos.set(caso, total);
      return total;
    } catch (x) {
      if (!(x instanceof ErrorEntrada)) throw x;
      // validarEntrada informa este mismo problema.
      return null;
    }
  };
  for (const e of entradas) {
    totalDe(e.caso);
    for (const p of validarEntrada(e.entrada, ahora, opcionesDe.get(e.caso))) problemas.push(`caso ${e.caso}: ${p.campo}: ${p.mensaje}`);
    if (e.referenciaCaso !== undefined) {
      if (e.referenciaCaso === e.caso || !casos.has(e.referenciaCaso)) {
        problemas.push(`caso ${e.caso}: referencia al caso ${e.referenciaCaso}, que no está en el lote (el lote trae: ${[...casos.keys()].join(', ')})`);
      } else if (!e.entrada.referencias?.some((r) => r.tipoDoc !== 'SET')) {
        problemas.push(`caso ${e.caso}: tiene referenciaCaso pero ninguna referencia a un documento`);
      }
    }
  }
  if (problemas.length > 0) throw new ErrorLote(`el lote tiene datos inválidos, no se reservó ningún folio:\n- ${problemas.join('\n- ')}`);

  // ── 3. Folios: se comprueba que alcanzan ANTES de reservar el primero (un set a medias quema folios) ──
  const faltan = new Map<number, number>();
  for (const e of entradas) {
    if (previoDe.get(claveCaso(setId, e.caso))?.folio == null) faltan.set(e.entrada.tipo, (faltan.get(e.entrada.tipo) ?? 0) + 1);
  }
  for (const [tipo, n] of faltan) {
    const hay = await foliosDisponibles(prisma, empresa.id, tipo, AMBIENTE);
    if (hay < n) throw new ErrorLote(`faltan folios del tipo ${tipo} en certificacion: el lote necesita ${n} y quedan ${hay}. Cargar un CAF de certificacion (scripts/cargar-caf.ts); no se reservó ningún folio`);
  }

  const servicio = await servicioDeCertificacion(deps, empresa.rut);
  const docs: Documento[] = [];
  for (const e of entradas) {
    const clave = claveCaso(setId, e.caso);
    let doc = previoDe.get(clave);
    if (!doc) {
      doc = await prisma.documento.create({
        data: {
          empresaId: empresa.id,
          servicioId: servicio.id,
          claveIdempotencia: clave,
          huellaSolicitud: huellas.get(e.caso)!,
          tipo: e.entrada.tipo,
          // Explícito: nunca el de la empresa (ya se comprobó que es certificación, pero el documento lo fija para siempre).
          ambiente: AMBIENTE,
          receptorRut: e.entrada.receptor.rut,
          fechaEmision: new Date(`${e.entrada.fechaEmision}T00:00:00Z`),
          montoTotal: montos.get(e.caso)!,
          solicitud: JSON.parse(JSON.stringify(e.entrada)),
          detalleEstado: `certificación: lote ${setId}, caso ${e.caso}`,
        },
      });
    }
    // En orden y de a uno; un documento que ya tiene folio devuelve el suyo sin tocar el CAF.
    try {
      const r = await reservarFolio(prisma, empresa.id, e.entrada.tipo, doc.id, { ambiente: AMBIENTE, umbral: 0, alertar: deps.alertar });
      doc = { ...doc, folio: r.folio, cafId: r.cafId };
    } catch (x) {
      if (x instanceof ErrorFolios) throw new ErrorLote(`caso ${e.caso}: ${x.message}`);
      throw x;
    }
    docs.push(doc);
  }

  // ── 4. Referencias → folio real, firma y un solo sobre ──
  const porCaso = new Map(entradas.map((e, i) => [e.caso, { e, doc: docs[i] }]));
  const resueltas = entradas.map((e) => {
    const entrada: EntradaDocumento = JSON.parse(JSON.stringify(e.entrada));
    if (e.referenciaCaso !== undefined) {
      const apunta = porCaso.get(e.referenciaCaso)!;
      const ref = entrada.referencias!.find((r) => r.tipoDoc !== 'SET')!;
      if (ref.tipoDoc !== apunta.doc.tipo) throw new ErrorLote(`caso ${e.caso}: la referencia dice tipo ${ref.tipoDoc} pero el caso ${e.referenciaCaso} es de tipo ${apunta.doc.tipo}`);
      ref.folio = String(apunta.doc.folio);
      ref.fecha = apunta.e.entrada.fechaEmision;
    }
    return entrada;
  });

  let envioId = docs[0].envioId;
  if (docs.some((d) => d.envioId !== envioId)) throw new ErrorLote('los documentos del lote apuntan a envíos distintos: estado inconsistente, revisar a mano antes de seguir');
  if (!envioId) {
    const cafs = new Map<string, ReturnType<typeof abrirCaf>>();
    const dtes: string[] = [];
    for (let i = 0; i < entradas.length; i++) {
      const doc = docs[i];
      if (!cafs.has(doc.cafId!)) cafs.set(doc.cafId!, abrirCaf(await prisma.caf.findUniqueOrThrow({ where: { id: doc.cafId! } }), deps.llaveMaestra));
      try {
        dtes.push(armarDte(resueltas[i], empresa, doc.folio!, cafs.get(doc.cafId!)!, cert, ahora, opcionesDe.get(entradas[i].caso)));
      } catch (x) {
        if (x instanceof ErrorEntrada) throw new ErrorLote(`caso ${entradas[i].caso}: no se pudo armar el documento: ${x.message}`);
        throw x;
      }
    }
    let xml: string;
    try {
      xml = armarEnvio(
        dtes,
        { rutEmisor: empresa.rut, rutEnvia: cert.rutTitular, rutReceptor: '60803000-K', fechaResolucion: fechaIso(empresa.resolucionFecha), numeroResolucion: empresa.resolucionNumero },
        cert,
        ahora,
      );
    } catch (x) {
      // El mensaje de armarEnvio trae los errores del XSD: nunca datos del certificado.
      throw new ErrorLote(`no se pudo armar el EnvioDTE del lote: ${x instanceof Error ? x.message : 'error'}`);
    }
    const clave = claveLote(empresa.rut, AMBIENTE, setId);
    await deps.almacen.guardar(clave, aIso88591(xml), 'application/xml');
    // El sobre y su enlace con los documentos van en una sola transacción: no queda un Envio huérfano.
    envioId = await prisma.$transaction(async (tx) => {
      const envio = await tx.envio.create({ data: { empresaId: empresa.id, xmlClave: clave, creadoEl: ahora } });
      for (let i = 0; i < docs.length; i++) {
        await tx.documento.update({
          where: { id: docs[i].id },
          data: { solicitud: JSON.parse(JSON.stringify(resueltas[i])), xmlClave: clave, envioId: envio.id, estado: 'firmado' },
        });
      }
      return envio.id;
    });
  }

  const resultado = (trackId: string, yaEnviado: boolean): ResultadoLote => ({
    trackId,
    yaEnviado,
    documentos: entradas.map((e, i) => ({ caso: e.caso, tipo: docs[i].tipo, folio: docs[i].folio!, documentoId: docs[i].id })),
  });

  // ── 5. Subida ──
  const envio = await prisma.envio.findUniqueOrThrow({ where: { id: envioId } });
  if (envio.trackId) return resultado(envio.trackId, true);
  if (opciones.trackId !== undefined) {
    // El operador vio el envío en el sitio del SII: se anota su trackId (sin subir nada) para poder consultarlo.
    if (!/^\d{1,20}$/.test(opciones.trackId)) throw new ErrorLote('el trackId debe ser numérico');
    await prisma.$transaction([
      prisma.envio.update({ where: { id: envio.id }, data: { trackId: opciones.trackId, trackIds: { push: opciones.trackId }, estado: 'enviado', subidaAmbigua: false, intentos: 0 } }),
      prisma.documento.updateMany({ where: { envioId: envio.id, estado: 'firmado' }, data: { estado: 'enviado', reintentoEl: null } }),
    ]);
    return resultado(opciones.trackId, false);
  }
  if (envio.subidaAmbigua && !opciones.resubir) {
    throw new ErrorLote(
      'una subida anterior de este lote falló sin una respuesta clara y pudo haber llegado al SII. Verificar en el sitio del SII (certificación, «Estado de envíos») si el envío figura; ' +
        'si figura, anotar su trackId con --trackid <n> (queda registrado y se consulta con «estado»); si no figura, repetir con --resubir',
    );
  }
  const xmlGuardado = await deps.almacen.leer(envio.xmlClave);
  if (!xmlGuardado) throw new ErrorLote(`no se encontró el XML del lote (${envio.xmlClave}) en el almacén: no se vuelve a firmar para no cambiar lo que ya tiene folios`);

  let token = await tokenDelSii(deps, AMBIENTE, cert);
  const subir = async (): Promise<string> => {
    // Se anota ANTES de subir que pudo llegar: si el proceso muere subiendo, el reintento lo sabrá.
    await prisma.envio.update({ where: { id: envio.id }, data: { intentos: { increment: 1 }, subidaAmbigua: true, ultimaVerificacion: ahora } });
    try {
      return await deps.clienteSii.subirEnvio(AMBIENTE, token, cert.rutTitular, empresa.rut, xmlGuardado);
    } catch (x) {
      // Un veredicto explícito del SII o un HTTP 4xx significa que no se procesó: repetir no puede duplicarlo.
      if (x instanceof ErrorSii && !subidaPudoLlegar(x)) await prisma.envio.update({ where: { id: envio.id }, data: { subidaAmbigua: false } });
      throw x;
    }
  };
  let trackId: string;
  try {
    trackId = await subir();
  } catch (x) {
    // Token vencido en el SII (STATUS 5): se pide otro y se reintenta una vez.
    if (x instanceof ErrorSii && (x.codigo === '5' || esErrorDeToken(x))) {
      deps.clienteSii.invalidarToken(AMBIENTE, cert.rutTitular);
      token = await tokenDelSii(deps, AMBIENTE, cert);
      trackId = await subir();
    } else {
      throw x;
    }
  }
  await prisma.$transaction([
    prisma.envio.update({ where: { id: envio.id }, data: { trackId, trackIds: { push: trackId }, estado: 'enviado', intentos: 0, subidaAmbigua: false, verificacionesNoRecibido: 0, ultimaVerificacion: null } }),
    // reintentoEl queda nulo y NO se agenda `seguir`: el seguimiento de un lote es la consulta manual `estado <trackId>`.
    prisma.documento.updateMany({ where: { envioId: envio.id, estado: 'firmado' }, data: { estado: 'enviado', reintentoEl: null } }),
  ]);
  return resultado(trackId, false);
}

/**
 * Consulta en el SII el estado de un envío de certificación y, si ya es final, lo copia al envío y a TODOS sus
 * documentos (el seguimiento del worker mira solo el primero y además entregaría PDF y correos).
 */
export async function consultarLote(deps: DependenciasLote, trackId: string): Promise<{ trackId: string; estado: string; detalle: string; documentos: number }> {
  const { prisma } = deps;
  const envio = await prisma.envio.findFirst({ where: { OR: [{ trackId }, { trackIds: { has: trackId } }] }, include: { empresa: true, documentos: true } });
  if (!envio) throw new ErrorLote(`no hay ningún envío con trackId ${trackId} en la base`);
  exigirCertificacion(envio.empresa);
  if (envio.documentos.some((d) => d.ambiente !== AMBIENTE)) throw new ErrorLote(`el envío ${trackId} no es de certificación`);
  const cert = certificadoDeEmpresa(envio.empresa, deps.llaveMaestra);
  const token = await tokenDelSii(deps, AMBIENTE, cert);
  const r = await deps.clienteSii.consultarEnvio(AMBIENTE, token, envio.empresa.rut, trackId);
  if (r.estado !== 'en_proceso') {
    await prisma.$transaction([
      prisma.envio.update({ where: { id: envio.id }, data: { estado: r.estado, respuesta: { estado: r.estado, detalle: r.detalle } } }),
      prisma.documento.updateMany({ where: { envioId: envio.id, estado: { in: ['firmado', 'enviado'] } }, data: { estado: r.estado, detalleEstado: r.detalle, reintentoEl: null } }),
    ]);
  }
  return { trackId, estado: r.estado, detalle: r.detalle, documentos: envio.documentos.length };
}
