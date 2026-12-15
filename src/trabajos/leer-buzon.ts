import type { EnviarCorreo } from '../correo/graph';
import { ErrorEnvioGraph } from '../correo/graph';
import { ErrorGraph, RespuestaDemasiadoGrande, RespuestaInvalidaGraph, type AdjuntoBuzon, type MensajeBuzon } from '../correo/buzon';
import { MAX_BYTES_ENVIO } from '../recepcion/leer-envio';
import { recibirEnvio } from '../recepcion/recibir';
import type { Empresa } from '../generated/prisma/client';
import type { DependenciasWorker } from './dependencias';

// Se vuelve a mirar un poco hacia atrás por si un correo llegó con retraso o con fecha anterior a la última leída;
// los ya revisados se saltan por `mensajeId`, así que repetir la ventana no cuesta más que una consulta por correo.
const DIAS_DE_HOLGURA = 2;
const DIAS_PRIMERA_VEZ = 30;
// Tope por vuelta: el worker hace de a un trabajo y parsear XML es síncrono. Lo que sobre queda para la siguiente.
// Con los acuses espaciados (2 s) 50 correos son ~100 s: caben en los 5 minutos entre vueltas.
const MAX_CORREOS_POR_VUELTA = 50;
// Exchange limita ~30 mensajes por minuto por casilla (y un acuse por EnvioDTE): una primera vuelta con decenas de
// acuses seguidos recibiría 429 en cadena. Entre un `sendMail` y el siguiente de la misma vuelta se espera esto.
const PAUSA_ENTRE_ACUSES_MS = 2000;
const MAX_XML_POR_CORREO = 10;
const HORAS_ENTRE_ALERTAS = 6;
// Si Graph no deja leer el buzón por más de esto, se avisa aunque cada falla sea «pasajera».
const MINUTOS_SIN_LEER_PARA_ALERTAR = 60;

export interface OpcionesLectura {
  /** Pausa mínima entre dos acuses de la misma vuelta (2 s por defecto; las pruebas la bajan a 0). */
  pausaAcusesMs?: number;
  dormir?: (ms: number) => Promise<void>;
}

export interface ResultadoLectura {
  /** Correos nuevos que se intentaron procesar en esta vuelta. */
  revisados: number;
  procesados: number;
  errores: number;
  /** Si Graph falló y la vuelta se cortó (se reintenta sola en 5 minutos). */
  fallaGraph?: string;
}

const esXml = (a: AdjuntoBuzon): boolean => /\.xml$/i.test(a.nombre) || a.tipo === 'application/xml' || a.tipo === 'text/xml';

// Una alerta de configuración (permiso revocado, empresa ambigua) se repetiría cada 5 minutos: una cada 6 horas.
const ultimaAlerta = new WeakMap<object, Map<string, number>>();
async function alertarEspaciado(deps: Pick<DependenciasWorker, 'alertar' | 'reloj'>, asunto: string, detalle: string): Promise<void> {
  const mapa = ultimaAlerta.get(deps) ?? new Map<string, number>();
  ultimaAlerta.set(deps, mapa);
  const ahora = deps.reloj().getTime();
  const antes = mapa.get(asunto);
  if (antes !== undefined && ahora - antes < HORAS_ENTRE_ALERTAS * 3_600_000) return;
  mapa.set(asunto, ahora);
  await deps.alertar(asunto, detalle);
}

// Desde cuándo (ms) fallan las vueltas SEGUIDAS, por instancia de dependencias. Una caída de Graph se reintenta sola y
// no alerta cada 5 minutos, pero si dura más de una hora el buzón está sin leerse con el plazo de reclamo corriendo.
const fallandoDesde = new WeakMap<object, number>();
async function vigilarVueltasFallidas(deps: Pick<DependenciasWorker, 'alertar' | 'reloj'>, falla: string | undefined): Promise<void> {
  if (!falla) {
    fallandoDesde.delete(deps);
    return;
  }
  const ahora = deps.reloj().getTime();
  const desde = fallandoDesde.get(deps) ?? ahora;
  fallandoDesde.set(deps, desde);
  if (ahora - desde >= MINUTOS_SIN_LEER_PARA_ALERTAR * 60_000) {
    await alertarEspaciado(deps, 'Buzón de recepción sin poder leerse', `Lleva ${Math.round((ahora - desde) / 60_000)} minutos sin leerse. Último error: ${falla}. Los DTE recibidos tienen un plazo de reclamo de 8 días corridos.`);
  }
}

/** La empresa dueña del buzón: la que lo tiene como correo de intercambio, o la única que exista. */
function empresaDelBuzon(empresas: Empresa[], buzon: string): Empresa | null {
  const propias = empresas.filter((e) => e.correoIntercambio.toLowerCase() === buzon);
  if (propias.length === 1) return propias[0];
  if (propias.length === 0 && empresas.length === 1) return empresas[0];
  return null;
}

interface ResultadoCorreo {
  resultado: 'sin_envio' | 'procesado' | 'ilegible' | 'error';
  detalle: string;
}

/** `enviarCorreo` que deja pasar al menos `pausaMs` entre un envío y el siguiente (por vuelta). */
function espaciar(deps: Pick<DependenciasWorker, 'reloj'>, enviar: EnviarCorreo, pausaMs: number, dormir: (ms: number) => Promise<void>): EnviarCorreo {
  let ultimo: number | undefined;
  return async (c) => {
    if (ultimo !== undefined && pausaMs > 0) {
      const falta = pausaMs - (deps.reloj().getTime() - ultimo);
      if (falta > 0) await dormir(falta);
    }
    try {
      await enviar(c);
    } finally {
      // También cuenta el intento que falló: un 429 no se arregla insistiendo.
      ultimo = deps.reloj().getTime();
    }
  };
}

// Hasta cuándo (ms) Graph pidió no volver a llamarlo (Retry-After de un 429), por instancia de dependencias.
const esperarHasta = new WeakMap<object, number>();

async function procesarCorreo(deps: DependenciasWorker, enviarCorreo: EnviarCorreo, empresa: Empresa, m: MensajeBuzon): Promise<ResultadoCorreo> {
  const buzon = deps.buzon!;
  // «Enviados» está en el mismo buzón: lo que mandamos nosotros (acuses y EnvioDTE de intercambio) no se procesa.
  if (m.remitente === buzon.direccion) return { resultado: 'sin_envio', detalle: 'enviado por el propio buzón' };
  const candidatos = (await buzon.adjuntos(m.id)).filter(esXml);
  if (candidatos.length === 0) return { resultado: 'sin_envio', detalle: 'sin adjunto XML' };

  const notas: string[] = [];
  let procesado = false;
  let ilegible = false;
  if (candidatos.length > MAX_XML_POR_CORREO) {
    ilegible = true;
    notas.push(`trae ${candidatos.length} adjuntos XML: solo se leen los primeros ${MAX_XML_POR_CORREO}`);
  }
  for (const a of candidatos.slice(0, MAX_XML_POR_CORREO)) {
    // El tamaño que declara Graph descarta sin bajar nada; después se vuelve a medir lo que de verdad llegó.
    if (a.tamano > MAX_BYTES_ENVIO) {
      ilegible = true;
      notas.push(`${a.nombre.slice(0, 80)}: pesa ${a.tamano} bytes (tope ${MAX_BYTES_ENVIO})`);
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await a.contenido();
    } catch (e) {
      if (!(e instanceof RespuestaDemasiadoGrande)) throw e;
      ilegible = true;
      notas.push(`${a.nombre.slice(0, 80)}: pesa más que el tope (${MAX_BYTES_ENVIO} bytes)`);
      continue;
    }
    if (bytes.length > MAX_BYTES_ENVIO) {
      ilegible = true;
      notas.push(`${a.nombre.slice(0, 80)}: pesa más que el tope (${MAX_BYTES_ENVIO} bytes)`);
      continue;
    }
    const r = await recibirEnvio({ ...deps, enviarCorreo }, empresa, bytes, m, a.nombre);
    if (r.resultado === 'procesado') procesado = true;
    if (r.resultado === 'ilegible') ilegible = true;
    if (r.detalle) notas.push(r.detalle);
  }
  return { resultado: procesado ? 'procesado' : ilegible ? 'ilegible' : 'sin_envio', detalle: notas.join(' | ').slice(0, 1000) };
}

/**
 * Trabajo `leer-buzon` (cada 5 minutos): lee el buzón de recepción, saltando los correos ya revisados, y a cada
 * adjunto XML le aplica `recibirEnvio`. Solo lee: nunca marca, mueve ni borra un correo.
 *
 * Nunca lanza. Si Graph falla de forma pasajera (429, 5xx, corte de red) al listar, al bajar un adjunto o al mandar el
 * acuse, la vuelta se corta y NO se anota nada del correo: se reintenta en la siguiente (reprocesar es seguro, el
 * `Recibido` no se duplica y el acuse sale en el reintento). Un 429 con `Retry-After` además frena las vueltas hasta
 * pasado ese plazo. Si falla algo nuestro al procesarlo (almacén, base, envío del acuse) el correo queda
 * `error` con el detalle y sale una alerta; no se reintenta solo: se borra su fila de `CorreoProcesado` para
 * reprocesarlo (docs/operacion.md). Un correo malo no detiene al resto.
 */
export async function leerBuzon(deps: DependenciasWorker, opciones: OpcionesLectura = {}): Promise<ResultadoLectura> {
  const r: ResultadoLectura = { revisados: 0, procesados: 0, errores: 0 };
  if (!deps.buzon || !deps.enviarCorreo) {
    console.warn('leer-buzon: GRAPH_* sin configurar, no se lee el buzón de recepción');
    return r;
  }
  const buzon = deps.buzon;
  const { prisma } = deps;
  const hasta = esperarHasta.get(deps);
  if (hasta !== undefined && deps.reloj().getTime() < hasta) {
    // Graph pidió esperar: llamarlo antes solo alarga el 429. Cuenta como vuelta fallida para la alerta de la hora.
    r.fallaGraph = `Graph pidió esperar (Retry-After) hasta ${new Date(hasta).toISOString()}`;
    await vigilarVueltasFallidas(deps, r.fallaGraph);
    return r;
  }
  esperarHasta.delete(deps);
  const enviarCorreo = espaciar(deps, deps.enviarCorreo, opciones.pausaAcusesMs ?? PAUSA_ENTRE_ACUSES_MS, opciones.dormir ?? ((ms) => new Promise<void>((ok) => setTimeout(ok, ms))));
  try {
    const empresa = empresaDelBuzon(await prisma.empresa.findMany(), buzon.direccion);
    if (!empresa) {
      await alertarEspaciado(deps, 'Buzón de recepción sin empresa', `No hay una única empresa con ${buzon.direccion} como correo de intercambio: no se leyó el buzón.`);
      return r;
    }
    const ahora = deps.reloj();
    const ultimo = (await prisma.correoProcesado.aggregate({ _max: { recibidoEl: true }, where: { empresaId: empresa.id } }))._max.recibidoEl;
    // Con correos ya revisados manda el último (menos la holgura), SIEMPRE: `buzonDesde` es solo el piso de la PRIMERA vuelta.
    // Si valiera siempre, cada reinicio del worker (que sin BUZON_DESDE lo pone en «ahora») lo subiría y dejaría sin leer
    // para siempre lo que llegó con el worker caído, lo que pasó de los 50 por vuelta y el correo que cortó una vuelta por 429.
    let desde: Date;
    if (ultimo) desde = new Date(ultimo.getTime() - DIAS_DE_HOLGURA * 86_400_000);
    else if (deps.buzonDesde) desde = deps.buzonDesde; // la primera vez no se revisa un mes de historia (cientos de acuses a proveedores)
    else desde = new Date(ahora.getTime() - DIAS_PRIMERA_VEZ * 86_400_000);

    for await (const m of buzon.listarDesde(desde)) {
      if (await prisma.correoProcesado.findUnique({ where: { mensajeId: m.id }, select: { id: true } })) continue;
      if (r.revisados >= MAX_CORREOS_POR_VUELTA) break;
      r.revisados++;
      let resultado: ResultadoCorreo;
      try {
        resultado = await procesarCorreo(deps, enviarCorreo, empresa, m);
      } catch (e) {
        if (e instanceof ErrorGraph && !(e instanceof RespuestaDemasiadoGrande) && !(e instanceof RespuestaInvalidaGraph)) {
          // Transporte (lectura o envío del acuse): Graph caído, red, 429 o token rechazado. Sin fila se reintenta en la próxima vuelta y se corta
          // esta (todo lo que sigue fallaría igual). Un 404 es un correo que desapareció entre la lista y la lectura:
          // se salta. Cualquier otro 4xx (403, 400…) es de ESE correo y cae abajo como `error` con alerta.
          // Una respuesta inválida (RespuestaInvalidaGraph) tampoco entra acá: reintentarla no la arregla y
          // cortar la vuelta trabaría el buzón entero detrás de un solo correo.
          if (e.estado === 0 || e.estado >= 500 || e.estado === 429 || e.estado === 401) {
            console.error(`leer-buzon: Graph falló con el correo ${m.id}: ${e.message}`);
            r.fallaGraph = e.message;
            if (e.reintentarEnS) {
              esperarHasta.set(deps, deps.reloj().getTime() + e.reintentarEnS * 1000);
              r.fallaGraph += ` (Retry-After ${e.reintentarEnS} s)`;
            }
            break;
          }
          // Un 404 del ENVÍO (la casilla remitente) no es un correo que desapareció: cae abajo como error con alerta.
          if (e.estado === 404 && !(e instanceof ErrorEnvioGraph)) {
            console.error(`leer-buzon: el correo ${m.id} ya no está en el buzón`);
            continue;
          }
        }
        r.errores++;
        const motivo = e instanceof Error ? e.message.slice(0, 500) : 'error';
        resultado = { resultado: 'error', detalle: motivo };
        await deps.alertar('Correo del buzón de recepción no procesado', `Correo ${m.id} de ${m.remitente || '(sin remitente)'} recibido el ${m.recibidoEl.toISOString()}: ${motivo}. Queda en «error»: se reprocesa borrando su fila de CorreoProcesado.`);
      }
      if (resultado.resultado === 'procesado') r.procesados++;
      try {
        await prisma.correoProcesado.create({
          data: {
            empresaId: empresa.id,
            mensajeId: m.id,
            internetMessageId: m.internetMessageId,
            remitente: m.remitente,
            recibidoEl: m.recibidoEl,
            resultado: resultado.resultado,
            detalle: resultado.detalle,
            procesadoEl: deps.reloj(),
          },
        });
      } catch (e) {
        // Dos vueltas a la vez (único mensajeId): la otra ya lo anotó.
        if ((e as { code?: string }).code !== 'P2002') throw e;
      }
    }
  } catch (e) {
    const motivo = e instanceof Error ? e.message : 'error';
    console.error(`leer-buzon: ${motivo}`);
    if (e instanceof ErrorGraph) {
      r.fallaGraph = motivo;
      if (e.reintentarEnS) esperarHasta.set(deps, deps.reloj().getTime() + e.reintentarEnS * 1000);
      // 5xx y cortes de red se arreglan solos; un 403/404 es de configuración (permiso, política de acceso) y alerta.
      if (e.estado >= 400 && e.estado < 500 && e.estado !== 429) await alertarEspaciado(deps, 'No se pudo leer el buzón de recepción', `${motivo}. Revisar el permiso Mail.Read y la política de acceso de aplicación (docs/operacion.md).`);
    } else {
      await alertarEspaciado(deps, 'Falla leyendo el buzón de recepción', motivo);
    }
  }
  await vigilarVueltasFallidas(deps, r.fallaGraph);
  return r;
}
