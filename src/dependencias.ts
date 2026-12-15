import type { Almacen } from './almacen';
import type { PrismaClient } from './db';
import type { Alertar } from './emision/folios';
import type { ClienteSii } from './trabajos/dependencias';

/** Encola un trabajo del worker (pg-boss en producción, registro en memoria en pruebas). */
export type Encolar = (cola: 'emitir' | 'seguir' | 'entregar', datos: Record<string, string>, opciones?: { esperaSegundos?: number }) => Promise<void>;

// Bordes inyectables del servidor: todo lo que toca red, base o reloj entra por
// acá para poder simularlo en pruebas sin tocar el SII, Graph ni R2.
export interface Dependencias {
  prisma: PrismaClient;
  reloj: () => Date;
  /** Llave maestra (32 bytes) con la que se cifran certificado y CAF. */
  llaveMaestra: Buffer;
  alertar: Alertar;
  umbralFolios: number;
  almacen: Almacen;
  encolar: Encolar;
  /**
   * El SII, para lo que la API hace en línea (registrar aceptación o reclamo de un recibido). Es obligatorio
   * para que `web.ts` no pueda olvidarlo: la prueba con el SII simulado pasaría y en producción daría 500.
   */
  clienteSii: ClienteSii;
}
