import { PgBoss } from 'pg-boss';
import type { Encolar } from './dependencias';

export const COLAS = ['emitir', 'seguir', 'entregar', 'recoger-pendientes', 'vigilar-certificado', 'sincronizar-directorio', 'leer-buzon', 'vigilar-plazos'] as const;

/**
 * Cola de trabajos sobre Postgres (pg-boss). Se usa tanto desde la API (solo
 * encolar) como desde el worker (consumir). Los reintentos los maneja cada
 * trabajo con su propia espera creciente (retryLimit 0): así el calendario de
 * 1, 2, 5, 15… minutos queda en nuestro código y se puede probar.
 */
export async function crearCola(connectionString: string): Promise<{ boss: PgBoss; encolar: Encolar }> {
  const boss = new PgBoss(connectionString);
  boss.on('error', (e) => console.error('pg-boss:', e.message));
  await boss.start();
  for (const c of COLAS) await boss.createQueue(c, { retryLimit: 0 });
  const encolar: Encolar = async (cola, datos, opciones) => {
    await boss.send(cola, datos, opciones?.esperaSegundos ? { startAfter: opciones.esperaSegundos } : undefined);
  };
  return { boss, encolar };
}
