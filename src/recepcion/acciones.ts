import type { PrismaClient } from '../db';
import type { EstadoRecibido } from '../generated/prisma/client';
import { fechaDeChile, type AccionSii, type EventoSii } from '../sii/reclamos';

/** Plazo legal para reclamar un DTE: 8 días corridos desde que el SII lo recibió (Ley 19.983). */
export const DIAS_PLAZO = 8;
/** A cuántos días del vencimiento se avisa (webhook repetido + alerta). */
export const DIAS_AVISO = 2;
/** Días que se espera la fecha de recepción del SII antes de sospechar que el documento no es legítimo. */
export const DIAS_SIN_RECEPCION_SII = 3;
export const DIA_MS = 86_400_000;
/**
 * Una marca de «acción en curso» más vieja que esto es de una petición que murió: ya no traba el documento. Son 5 minutos
 * (no 2) porque una acción puede incluir token, la llamada, su reintento por token vencido y la lectura del historial,
 * cada una con sus reintentos y tiempos de espera: con 2 una petición lenta pero viva perdía la marca y entraba otra.
 */
export const MINUTOS_ACCION_EN_CURSO = 5;

export const ACCIONES: readonly AccionSii[] = ['ACD', 'RCD', 'ERM', 'RFP', 'RFT'];

/** Fin del plazo de reclamo: exactamente 8×24 h después de la recepción en el SII. */
export const plazoDesde = (recepcionSii: Date): Date => new Date(recepcionSii.getTime() + DIAS_PLAZO * DIA_MS);

const DIA_EN_CHILE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * Corte LOCAL para negarse a registrar una acción sin preguntarle al SII: el fin del día calendario (hora de Chile) en
 * que cae `plazoVenceEl`. El plazo exacto (+8×24 h) solo informa y dispara el aviso; la ley dice «ocho días corridos»
 * y si el SII cuenta por día calendario, un 422 local con el plazo exacto rechazaría —sin vuelta atrás— un reclamo que
 * el SII todavía acepta. Mientras no haya corte local pasado, decide el SII. La «medianoche» que no existe en el
 * cambio de hora de primavera la resuelve `fechaDeChile` (se corre hacia adelante).
 */
export function limiteLocal(plazoVenceEl: Date): Date {
  const [anio, mes, dia] = DIA_EN_CHILE.format(plazoVenceEl).split('-').map(Number);
  const sig = new Date(Date.UTC(anio, mes - 1, dia + 1));
  const dosDig = (n: number) => String(n).padStart(2, '0');
  const corte = fechaDeChile(`${sig.getUTCFullYear()}-${dosDig(sig.getUTCMonth() + 1)}-${dosDig(sig.getUTCDate())} 00:00:00`);
  // fechaDeChile solo devuelve null con texto inválido; este se arma bien. Respaldo: 24 h exactas.
  return corte ?? new Date(plazoVenceEl.getTime() + DIA_MS);
}

/** ACD y ERM dejan el documento aceptado; RCD, RFP y RFT lo reclaman. Cualquier otro código no es una acción del receptor. */
export function estadoDeAccion(accion: string): Extract<EstadoRecibido, 'aceptado' | 'reclamado'> | null {
  if (accion === 'ACD' || accion === 'ERM') return 'aceptado';
  if (accion === 'RCD' || accion === 'RFP' || accion === 'RFT') return 'reclamado';
  return null;
}

/**
 * La acción real del receptor según el historial del SII: el último de los cinco eventos conocidos (el historial
 * llega sin ordenar y trae el código tal cual, incluidos los que el SII agregue después). Null si no hay ninguno.
 */
export function accionReal(eventos: EventoSii[]): EventoSii | null {
  const propios = eventos.filter((e) => estadoDeAccion(e.accion) !== null);
  if (propios.length === 0) return null;
  return propios.reduce((a, b) => (b.fecha.getTime() >= a.fecha.getTime() ? b : a));
}

/**
 * Anota una marca en `Recibido.alertas` solo si no estaba. Devuelve true si la puso ahora: así «una sola vez» vale
 * aunque corran dos procesos a la vez, y el merge es atómico (`registrarConflictos` también escribe en `alertas`:
 * leer-mezclar-escribir en la aplicación podría pisarle su anotación).
 */
export async function marcarAlerta(prisma: PrismaClient, recibidoId: string, clave: string, valor: string): Promise<boolean> {
  const n = await prisma.$executeRaw`
    UPDATE "Recibido" SET "alertas" = "alertas" || jsonb_build_object(${clave}::text, ${valor}::text), "actualizadoEl" = now()
    WHERE "id" = ${recibidoId} AND NOT jsonb_exists("alertas", ${clave}::text)`;
  return n === 1;
}

/**
 * Guarda la acción registrada en el SII y pasa el documento a aceptado/reclamado. Condicional: solo si todavía no
 * tiene acción (la ruta y el trabajo diario pueden cruzarse); devuelve si lo cambió. `soloRecibido` además exige
 * que siga en `recibido` (el trabajo no debe pisar un estado que otro ya movió).
 */
export async function guardarAccion(
  prisma: PrismaClient,
  recibidoId: string,
  accion: string,
  el: Date,
  opts: { soloRecibido?: boolean } = {},
): Promise<boolean> {
  const estado = estadoDeAccion(accion);
  if (!estado) throw new Error(`acción desconocida: ${accion}`);
  const r = await prisma.recibido.updateMany({
    where: { id: recibidoId, accionSii: null, ...(opts.soloRecibido ? { estado: 'recibido' } : {}) },
    data: { accionSii: accion, accionEl: el, estado },
  });
  return r.count === 1;
}
