import { certificadoDeEmpresa } from '../emision/certificados';
import type { Empresa, Recibido } from '../generated/prisma/client';
import { accionReal, DIA_MS, DIAS_AVISO, DIAS_SIN_RECEPCION_SII, guardarAccion, limiteLocal, marcarAlerta, plazoDesde } from '../recepcion/acciones';
import type { Ambiente } from '../sii/ambientes';
import type { DependenciasWorker } from './dependencias';
import { conReintentoDeToken, tokenDelSii } from './token';

// Tope por corrida: cada fila puede costar una o dos llamadas al SII. Lo que sobre se ve mañana.
const MAX_POR_CORRIDA = 500;

export interface ResultadoVigilancia {
  revisados: number;
  /** Fechas de recepción del SII que se completaron ahora. */
  fechasCompletadas: number;
  avisos: number;
  aceptadosTacitos: number;
  /** Documentos cuya acción real (hecha por otra vía) se descubrió y se guardó. */
  accionesDescubiertas: number;
  sinRecepcionSii: number;
  /** Filas que quedaron para mañana por un fallo (SII caído, token…). */
  errores: number;
}

type ConEmpresa = Recibido & { empresa: Empresa };

/**
 * Trabajo `vigilar-plazos` (una vez al día): vigila el plazo de 8 días corridos para reclamar los DTE recibidos.
 *  1. Completa la fecha de recepción del SII que faltaba (de ahí sale `plazoVenceEl`).
 *  2. Si pasan 3 días y el SII sigue sin registrar el documento, avisa una vez («puede no ser legítimo»: la firma y
 *     el timbre no prueban autenticidad, el certificado y el CAF vienen dentro del documento) y NUNCA lo da por
 *     aceptado.
 *  3. A 2 días del vencimiento repite el webhook `documento_recibido` (ahora con el plazo) y alerta una vez.
 *  4. Vencido y sin acción: solo pasa a `aceptado_tacito` si `listarEventos` confirma que nadie actuó por otra vía;
 *     si hay una acción real se guarda esa, y si el historial no se puede leer se reintenta mañana.
 *
 * Nunca lanza: una fila con problemas no puede costar el día de las demás.
 */
export async function vigilarPlazos(deps: DependenciasWorker, opts: { maxPorCorrida?: number } = {}): Promise<ResultadoVigilancia> {
  const { prisma } = deps;
  const ahora = deps.reloj();
  const r: ResultadoVigilancia = { revisados: 0, fechasCompletadas: 0, avisos: 0, aceptadosTacitos: 0, accionesDescubiertas: 0, sinRecepcionSii: 0, errores: 0 };

  // Con tope por corrida, primero los que ya tienen plazo (los más cercanos a vencer antes) y después los que el SII
  // aún no registra, los nuevos primero: un lote de documentos falsos (que nunca tendrán fecha) no puede dejar sin
  // revisar a los legítimos.
  const tope = opts.maxPorCorrida ?? MAX_POR_CORRIDA;
  const base = { estado: 'recibido' as const, accionSii: null };
  const conPlazo = await prisma.recibido.findMany({ where: { ...base, plazoVenceEl: { not: null } }, include: { empresa: true }, orderBy: { plazoVenceEl: 'asc' }, take: tope });
  const sinPlazo =
    conPlazo.length >= tope ? [] : await prisma.recibido.findMany({ where: { ...base, plazoVenceEl: null }, include: { empresa: true }, orderBy: { creadoEl: 'desc' }, take: tope - conPlazo.length });
  const pendientes = [...conPlazo, ...sinPlazo];

  // Un token por empresa y ambiente en toda la corrida; si falla se avisa una vez y esas filas esperan a mañana.
  const tokens = new Map<string, Promise<string | null>>();
  const tokenPara = (x: ConEmpresa): Promise<string | null> => {
    const clave = `${x.empresaId}|${x.ambiente}`;
    let t = tokens.get(clave);
    if (!t) {
      t = (async () => {
        try {
          return await tokenDelSii(deps, x.ambiente as Ambiente, certificadoDeEmpresa(x.empresa, deps.llaveMaestra));
        } catch (e) {
          await deps.alertar('No se pudo vigilar el plazo de los DTE recibidos', `Sin token del SII para ${x.empresa.rut} (${x.ambiente}): ${e instanceof Error ? e.message : 'error'}. Los plazos de reclamo siguen corriendo; se reintenta mañana.`);
          return null;
        }
      })();
      tokens.set(clave, t);
    }
    return t;
  };

  // Llamada al servicio de reclamos con el token de la corrida; si el SII lo rechaza se renueva (y se guarda el nuevo para
  // las filas que siguen) y se reintenta una vez.
  const conToken = async <T>(x: ConEmpresa, token: string, llamada: (t: string) => Promise<T>): Promise<T> => {
    const ref = { token };
    try {
      return await conReintentoDeToken(deps, x.ambiente as Ambiente, certificadoDeEmpresa(x.empresa, deps.llaveMaestra), ref, llamada);
    } finally {
      if (ref.token !== token) tokens.set(`${x.empresaId}|${x.ambiente}`, Promise.resolve(ref.token));
    }
  };

  for (const x of pendientes) {
    r.revisados++;
    try {
      await revisar(x);
    } catch (e) {
      r.errores++;
      console.error(`vigilar-plazos: recibido ${x.id}: ${e instanceof Error ? e.message : 'error'}`);
    }
  }
  return r;

  async function revisar(x: ConEmpresa): Promise<void> {
    const ambiente = x.ambiente as Ambiente;
    const doc = { emisorRut: x.emisorRut, tipo: x.tipo, folio: x.folio };
    let plazo = x.plazoVenceEl;

    if (!x.fechaRecepcionSii || !plazo) {
      const token = await tokenPara(x);
      if (!token) return void r.errores++;
      let fecha: Date | null;
      try {
        fecha = await conToken(x, token, (t) => deps.clienteSii.consultarFechaRecepcion(ambiente, t, doc));
      } catch (e) {
        r.errores++;
        console.error(`vigilar-plazos: fecha de recepción de ${x.id}: ${e instanceof Error ? e.message : 'error'}`);
        return;
      }
      if (!fecha) {
        // El SII no lo registra. Un documento falso con certificado y CAF propios no pasaría de acá: jamás se
        // acepta tácitamente algo que el SII no reconoce.
        if (ahora.getTime() - x.creadoEl.getTime() >= DIAS_SIN_RECEPCION_SII * DIA_MS) {
          r.sinRecepcionSii++;
          if (await marcarAlerta(prisma, x.id, 'sinRecepcionSii', ahora.toISOString())) {
            await deps.alertar(
              'DTE recibido que el SII no registra',
              `El SII no registra la recepción de este documento: puede no ser legítimo. Recibido ${x.id} (${x.emisorRut}, tipo ${x.tipo}, folio ${x.folio}, total ${x.montoTotal}), llegó hace ${Math.floor((ahora.getTime() - x.creadoEl.getTime()) / DIA_MS)} días. Verificar con el emisor y con el SII; no se aceptará tácitamente.`,
            );
          }
        }
        return;
      }
      plazo = plazoDesde(fecha);
      await prisma.recibido.update({ where: { id: x.id }, data: { fechaRecepcionSii: fecha, plazoVenceEl: plazo } });
      x = { ...x, fechaRecepcionSii: fecha, plazoVenceEl: plazo };
      r.fechasCompletadas++;
    }

    const falta = plazo.getTime() - ahora.getTime();
    if (falta > 0) {
      if (falta <= DIAS_AVISO * DIA_MS && (await marcarAlerta(prisma, x.id, 'plazo', ahora.toISOString()))) {
        r.avisos++;
        try {
          await deps.notificarRecibido(x.empresa.rut, {
            tipo: 'documento_recibido',
            recibidoId: x.id,
            ambiente,
            emisorRut: x.emisorRut,
            documentoTipo: x.tipo,
            folio: x.folio,
            montoTotal: x.montoTotal,
            plazoVenceEl: plazo.toISOString(),
          });
        } catch (e) {
          await deps.alertar('Aviso de plazo sin entregar', `Recibido ${x.id}: ${e instanceof Error ? e.message : 'error'}`);
        }
        await deps.alertar(
          'DTE recibido por vencer sin respuesta',
          `Recibido ${x.id} (${x.emisorRut}, tipo ${x.tipo}, folio ${x.folio}, total ${x.montoTotal}) vence el ${plazo.toISOString()} y no tiene acción: si no se acepta o reclama queda aceptado tácitamente.`,
        );
      }
      return;
    }

    // Pasado el plazo exacto todavía se puede actuar hasta el fin del día calendario (ver `limiteLocal`): recién ahí es «vencido».
    if (ahora.getTime() < limiteLocal(plazo).getTime()) return;
    // Vencido. Antes de darlo por aceptado tácitamente se mira el historial del SII: pudo actuar otra persona por la web.
    const token = await tokenPara(x);
    if (!token) return void r.errores++;
    let eventos;
    try {
      eventos = await conToken(x, token, (t) => deps.clienteSii.listarEventos(ambiente, t, doc));
    } catch (e) {
      r.errores++;
      console.error(`vigilar-plazos: historial de ${x.id}: ${e instanceof Error ? e.message : 'error'}`);
      return;
    }
    const real = accionReal(eventos);
    if (real) {
      if (await guardarAccion(prisma, x.id, real.accion, real.fecha, { soloRecibido: true })) {
        r.accionesDescubiertas++;
        await prisma.auditoria.create({ data: { accion: 'recibido_accion_descubierta', empresaRut: x.empresa.rut, datos: { recibidoId: x.id, accion: real.accion, accionEl: real.fecha.toISOString() } } });
      }
      return;
    }
    if (eventos.length > 0) {
      // Hay eventos que no son ninguna de las cinco acciones: no se sabe qué significan, no se da por aceptado.
      if (await marcarAlerta(prisma, x.id, 'eventosDesconocidos', ahora.toISOString())) {
        await deps.alertar('DTE recibido con eventos desconocidos en el SII', `Recibido ${x.id} (${x.emisorRut}, tipo ${x.tipo}, folio ${x.folio}) venció su plazo con eventos que no se reconocen (${eventos.map((e) => e.accion).join(', ')}): no se aceptó tácitamente; revisar a mano.`);
      }
      return;
    }
    const n = await prisma.recibido.updateMany({ where: { id: x.id, estado: 'recibido', accionSii: null }, data: { estado: 'aceptado_tacito' } });
    if (n.count === 1) {
      r.aceptadosTacitos++;
      await prisma.auditoria.create({ data: { accion: 'recibido_aceptado_tacito', empresaRut: x.empresa.rut, datos: { recibidoId: x.id, plazoVenceEl: plazo.toISOString() } } });
    }
  }
}
