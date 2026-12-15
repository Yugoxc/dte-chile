import type { Dependencias } from '../dependencias';
import type { PrismaClient } from '../db';
import { certificadoDeEmpresa } from '../emision/certificados';
import { foliosDisponibles } from '../emision/folios';
import { fechaChile } from '../emision/validacion';
import { hostSii } from '../sii/ambientes';
import { TIPOS_DTE_PERMITIDOS } from '../sii/caf';
import { diasParaVencer } from '../sii/certificado';
import { ErrorSii } from '../sii/errores';
import { SERVICIO_CERTIFICACION } from '../certificacion/emitir-lote';

// Paso de certificación a producción. Es el único camino para cambiar `Empresa.ambiente` a `produccion`
// y NO tiene vuelta atrás automática: volver a certificación sería una decisión manual (docs/operacion.md).
//
// Lo que NO hace, a propósito: los documentos que ya existen conservan su `ambiente` (se fija al
// crearlos), de modo que uno de certificación que se reanude después sigue yendo a maullin con su CAF
// de certificación. Por eso solo se exige que no queden documentos de certificación EN CURSO.

/** Cuántos días de margen debe tener el certificado: producción no se enciende con uno por vencer. */
const DIAS_MINIMOS_CERTIFICADO = 30;

/** No se puede pasar a producción (resolución inválida o empresa en otro estado, o faltas sin resolver). */
export class ErrorProduccion extends Error {
  constructor(
    mensaje: string,
    /** Lo que falta, cuando el motivo es la revisión (vacío si no). */
    public readonly faltas: string[] = [],
  ) {
    super(mensaje);
    this.name = 'ErrorProduccion';
  }
}

export type DependenciasProduccion = Pick<Dependencias, 'prisma' | 'reloj' | 'llaveMaestra' | 'clienteSii'>;

export interface ResolucionProduccion {
  resolucionNumero: number;
  /** AAAA-MM-DD. */
  resolucionFecha: string;
}

export interface QuienPasa {
  servicioId?: string;
  via?: string;
}

// `tx` de una transacción interactiva también calza: solo se usan estas dos tablas.
type Bd = Pick<PrismaClient, 'caf' | 'documento'>;

/**
 * Revisiones que dependen solo de la base: CAF de producción por tipo, certificado con margen y
 * documentos de certificación en curso. Se repiten dentro de la transacción del cambio.
 */
async function faltasDeBd(bd: Bd, empresa: { id: string; certificadoVenceEl: Date }, ahora: Date): Promise<string[]> {
  const faltas: string[] = [];

  for (const tipo of TIPOS_DTE_PERMITIDOS) {
    // Un CAF de certificación no sirve en producción (y el rango de folios es otro): se cuenta por ambiente.
    if ((await foliosDisponibles(bd, empresa.id, tipo, 'produccion')) <= 0) {
      faltas.push(`no hay CAF de producción con folios del tipo ${tipo}: pedirlo en el SII y cargarlo con ambiente produccion`);
    }
  }

  const dias = diasParaVencer({ venceEl: empresa.certificadoVenceEl }, ahora);
  if (dias <= DIAS_MINIMOS_CERTIFICADO) {
    faltas.push(
      dias < 0
        ? 'el certificado está vencido: renovarlo y cargarlo de nuevo'
        : `el certificado vence en ${dias} día(s): debe quedarle más de ${DIAS_MINIMOS_CERTIFICADO}; renovarlo y cargarlo de nuevo`,
    );
  }

  // «De certificación» = del servicio interno de la certificación o de ambiente certificacion, sea quien sea
  // el servicio: los dos van a maullin y siguen en curso hasta que el SII los resuelva.
  const pendientes = await bd.documento.groupBy({
    by: ['estado'],
    where: {
      empresaId: empresa.id,
      estado: { in: ['en_cola', 'firmado', 'enviado'] },
      OR: [{ ambiente: 'certificacion' }, { servicio: { nombre: SERVICIO_CERTIFICACION } }],
    },
    _count: { _all: true },
  });
  if (pendientes.length > 0) {
    const detalle = pendientes.map((p) => `${p._count._all} ${p.estado}`).join(', ');
    faltas.push(`hay documentos de certificación sin terminar (${detalle}): esperar a que el SII los resuelva o dejarlos en error`);
  }
  return faltas;
}

/**
 * Qué falta para pasar a producción. `listo` solo si no falta nada. Pide un token a palena (el host de
 * producción) con el certificado real de la empresa: es la prueba de que el SII reconoce al titular
 * allá; no sube nada ni emite nada.
 */
export async function revisarProduccion(deps: DependenciasProduccion, empresaId: string): Promise<{ listo: boolean; faltas: string[] }> {
  const empresa = await deps.prisma.empresa.findUniqueOrThrow({ where: { id: empresaId } });
  if (empresa.ambiente === 'produccion') return { listo: false, faltas: ['la empresa ya está en producción'] };

  const ahora = deps.reloj();
  const faltas = await faltasDeBd(deps.prisma, empresa, ahora);

  const host = hostSii('produccion');
  let cert;
  try {
    cert = certificadoDeEmpresa(empresa, deps.llaveMaestra);
  } catch {
    // Sin detalle: el mensaje de un .pfx ilegible no debe viajar a una respuesta ni a un log.
    faltas.push('no se pudo abrir el certificado guardado: volver a cargarlo con scripts/cargar-empresa.ts');
  }
  if (cert) {
    try {
      await deps.clienteSii.obtenerToken('produccion', cert);
    } catch (e) {
      const motivo = e instanceof ErrorSii ? e.message : `error inesperado (${e instanceof Error ? e.name : 'desconocido'})`;
      faltas.push(`no se obtuvo token de ${host} con el certificado de la empresa: ${motivo}`);
    }
  }
  return { listo: faltas.length === 0, faltas };
}

function validarResolucion(r: ResolucionProduccion, ahora: Date): void {
  if (!Number.isInteger(r.resolucionNumero) || r.resolucionNumero <= 0) {
    throw new ErrorProduccion('el número de la resolución de producción debe ser un entero positivo');
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(r.resolucionFecha);
  const fecha = m ? new Date(`${r.resolucionFecha}T00:00:00Z`) : null;
  // Date acepta «2014-02-31» corrigiéndola a marzo: se comprueba que vuelva igual.
  if (!fecha || Number.isNaN(fecha.getTime()) || fecha.toISOString().slice(0, 10) !== r.resolucionFecha) {
    throw new ErrorProduccion('la fecha de la resolución debe ser una fecha real AAAA-MM-DD');
  }
  if (r.resolucionFecha > fechaChile(ahora)) throw new ErrorProduccion('la fecha de la resolución no puede ser futura');
}

/**
 * Cambia la empresa a producción con la resolución de producción y deja constancia en `Auditoria`.
 * Solo si la revisión no deja faltas. Sin vuelta atrás automática.
 *
 * Atómico: la revisión que toca el SII va primero (no se puede mantener una transacción abierta
 * mientras se espera a la red); después, en UNA transacción, se bloquea la fila de la empresa, se
 * repiten las revisiones de base y se cambia con la condición `ambiente = 'certificacion'`. Dos
 * llamadas a la vez: la segunda espera el bloqueo, ve la empresa ya en producción y no aplica nada.
 */
export async function pasarAProduccion(deps: DependenciasProduccion, empresaId: string, resolucion: ResolucionProduccion, quien: QuienPasa = {}): Promise<void> {
  const ahora = deps.reloj();
  validarResolucion(resolucion, ahora);

  const previa = await revisarProduccion(deps, empresaId);
  if (!previa.listo) throw new ErrorProduccion(`no se puede pasar a producción: ${previa.faltas.join('; ')}`, previa.faltas);

  await deps.prisma.$transaction(async (tx) => {
    // Bloquea la fila: la otra llamada espera acá y, al entrar, lee el ambiente ya cambiado.
    await tx.$queryRaw`SELECT id FROM "Empresa" WHERE id = ${empresaId} FOR UPDATE`;
    const empresa = await tx.empresa.findUniqueOrThrow({ where: { id: empresaId } });
    if (empresa.ambiente !== 'certificacion') throw new ErrorProduccion('la empresa ya está en producción', ['la empresa ya está en producción']);

    // Lo que pudo cambiar mientras se hablaba con el SII (un documento nuevo, un CAF agotado).
    const faltas = await faltasDeBd(tx, empresa, ahora);
    if (faltas.length > 0) throw new ErrorProduccion(`no se puede pasar a producción: ${faltas.join('; ')}`, faltas);

    const r = await tx.empresa.updateMany({
      where: { id: empresaId, ambiente: 'certificacion' },
      data: {
        ambiente: 'produccion',
        resolucionNumero: resolucion.resolucionNumero,
        resolucionFecha: new Date(`${resolucion.resolucionFecha}T00:00:00Z`),
        produccionDesde: ahora,
      },
    });
    if (r.count === 0) throw new ErrorProduccion('la empresa ya está en producción', ['la empresa ya está en producción']);

    await tx.auditoria.create({
      data: {
        servicioId: quien.servicioId ?? null,
        accion: 'paso_a_produccion',
        empresaRut: empresa.rut,
        datos: {
          via: quien.via ?? 'api',
          resolucionNumero: resolucion.resolucionNumero,
          resolucionFecha: resolucion.resolucionFecha,
          resolucionAnterior: { numero: empresa.resolucionNumero, fecha: empresa.resolucionFecha.toISOString().slice(0, 10) },
          produccionDesde: ahora.toISOString(),
        },
      },
    });
  });
}
