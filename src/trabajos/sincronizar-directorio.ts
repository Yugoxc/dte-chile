import { leerDirectorio } from '../sii/directorio';
import { certificadoDeEmpresa } from '../emision/certificados';
import type { Ambiente } from '../sii/ambientes';
import type { DependenciasWorker } from './dependencias';
import { tokenDelSii } from './token';

// Filas por INSERT. El archivo real puede tener cientos de miles de contribuyentes y el worker corre de a
// un trabajo por vez: una fila por consulta (o un solo INSERT gigante) lo dejaría ocupado un buen rato.
const TANDA = 2000;
/**
 * Si el archivo trae menos de esta fracción de las filas que ya hay guardadas se sospecha de una bajada
 * cortada o de un formato que cambió, y no se toca nada: el directorio solo crece o se corrige de a poco.
 */
const MINIMO_RELATIVO = 0.5;

export interface ResultadoSincronizacion {
  ambiente: Ambiente;
  /** Contribuyentes válidos y distintos del archivo. */
  filas: number;
  /** Líneas del archivo que no se pudieron leer y se saltaron. */
  descartadas: number;
  /** false si no se tocó la tabla (la bajada falló o el archivo no pasó la regla del 50 %). */
  aplicado: boolean;
}

/**
 * Trabajo diario `sincronizar-directorio`: baja el directorio del SII de producción (siempre) y de certificación (si hay una empresa en él) y lo deja en
 * `ContribuyenteAutorizado` (upsert; lo que ya no figura se borra). Es la fuente del correo de intercambio
 * al que se manda el EnvioDTE del receptor. Un fallo en un ambiente alerta y sigue con el otro; nunca borra
 * nada si el archivo no se ve completo.
 */
export async function sincronizarDirectorio(deps: Pick<DependenciasWorker, 'prisma' | 'reloj' | 'alertar' | 'llaveMaestra' | 'clienteSii'>): Promise<ResultadoSincronizacion[]> {
  const empresas = await deps.prisma.empresa.findMany({ orderBy: { creadoEl: 'asc' } });
  // Un ambiente se baja una vez aunque haya varias empresas: el directorio es el mismo para todas.
  // El de PRODUCCIÓN se baja siempre que haya alguna empresa: los proveedores reales (su resolución es de producción)
  // llegan al buzón aunque la empresa siga en certificación, y el acuse va al correo del directorio de su ambiente.
  // El de certificación solo si hay una empresa en certificación. Sin empresa en producción se firma con la primera.
  const porAmbiente = new Map<Ambiente, (typeof empresas)[number]>();
  const enCertificacion = empresas.find((e) => e.ambiente === 'certificacion');
  const enProduccion = empresas.find((e) => e.ambiente === 'produccion') ?? empresas[0];
  if (enCertificacion) porAmbiente.set('certificacion', enCertificacion);
  if (enProduccion) porAmbiente.set('produccion', enProduccion);

  const resultados: ResultadoSincronizacion[] = [];
  for (const [ambiente, empresa] of porAmbiente) {
    try {
      resultados.push(await sincronizarAmbiente(deps, ambiente, empresa));
    } catch (e) {
      resultados.push({ ambiente, filas: 0, descartadas: 0, aplicado: false });
      await deps.alertar('Directorio de intercambio: no se pudo actualizar', `Ambiente ${ambiente}: ${e instanceof Error ? e.message : 'error'}. Se sigue usando el directorio guardado; se reintenta mañana.${ambiente === 'produccion' && !empresas.some((x) => x.ambiente === 'produccion') ? ' (La empresa aún está en certificación: el directorio de producción sirve para responder a proveedores reales; el de certificación no se ve afectado.)' : ''}`);
    }
  }
  return resultados;
}

async function sincronizarAmbiente(
  deps: Pick<DependenciasWorker, 'prisma' | 'reloj' | 'alertar' | 'llaveMaestra' | 'clienteSii'>,
  ambiente: Ambiente,
  empresa: Parameters<typeof certificadoDeEmpresa>[0],
): Promise<ResultadoSincronizacion> {
  const { prisma } = deps;
  const cert = certificadoDeEmpresa(empresa, deps.llaveMaestra);
  // VERIFICAR: que palena sirva el directorio (y dé token) a una empresa que aún no está en producción; si no, esta
  // bajada falla cada día con una alerta y la de certificación sigue sin afectarse (cada ambiente se atiende aparte).
  const token = await tokenDelSii(deps, ambiente, cert);
  const texto = await deps.clienteSii.descargarDirectorio(ambiente, token);

  const leido = leerDirectorio(texto);
  // El archivo podría repetir un RUT; ON CONFLICT DO UPDATE falla si una misma instrucción lo toca dos veces. Gana el último.
  const unicos = [...new Map(leido.contribuyentes.map((c) => [c.rut, c])).values()];
  const guardadas = await prisma.contribuyenteAutorizado.count({ where: { ambiente } });
  const base = { ambiente, filas: unicos.length, descartadas: leido.descartadas };

  if (unicos.length === 0 || unicos.length < guardadas * MINIMO_RELATIVO) {
    await deps.alertar(
      'Directorio de intercambio sospechoso: no se actualizó',
      `Ambiente ${ambiente}: el archivo del SII trae ${unicos.length} contribuyente(s) válido(s) (${leido.descartadas} línea(s) ilegible(s)) y hay ${guardadas} guardados. ` +
        'Se dejó el directorio como estaba. Revisar si cambió el formato o la ruta del archivo (RUTAS.directorio, src/sii/directorio.ts).',
    );
    return { ...base, aplicado: false };
  }

  // La hora de esta pasada marca las filas vistas: las que queden con otra fecha ya no están en el archivo.
  // La hora va como texto UTC y no como Date: así raw y Prisma leen lo mismo, sin depender de la zona del servidor.
  const ahora = deps.reloj().toISOString();
  for (let i = 0; i < unicos.length; i += TANDA) {
    const t = unicos.slice(i, i + TANDA);
    await prisma.$executeRaw`
      INSERT INTO "ContribuyenteAutorizado" ("ambiente", "rut", "razonSocial", "resolucionNumero", "resolucionFecha", "correoIntercambio", "actualizadoEl")
      SELECT ${ambiente}::text, d."rut", d."razonSocial", d."resolucionNumero", d."resolucionFecha", d."correoIntercambio", (${ahora}::timestamptz AT TIME ZONE 'UTC')
      FROM unnest(${t.map((c) => c.rut)}::text[], ${t.map((c) => c.razonSocial)}::text[], ${t.map((c) => c.resolucionNumero)}::int[], ${t.map((c) => c.resolucionFecha.toISOString().slice(0, 10))}::date[], ${t.map((c) => c.correoIntercambio)}::text[])
        AS d("rut", "razonSocial", "resolucionNumero", "resolucionFecha", "correoIntercambio")
      ON CONFLICT ("ambiente", "rut") DO UPDATE SET
        "razonSocial" = EXCLUDED."razonSocial", "resolucionNumero" = EXCLUDED."resolucionNumero",
        "resolucionFecha" = EXCLUDED."resolucionFecha", "correoIntercambio" = EXCLUDED."correoIntercambio",
        "actualizadoEl" = EXCLUDED."actualizadoEl"`;
  }
  await prisma.$executeRaw`DELETE FROM "ContribuyenteAutorizado" WHERE "ambiente" = ${ambiente}::text AND "actualizadoEl" <> (${ahora}::timestamptz AT TIME ZONE 'UTC')`;
  return { ...base, aplicado: true };
}
