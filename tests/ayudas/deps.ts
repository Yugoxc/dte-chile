import { randomBytes } from 'node:crypto';
import { AlmacenMemoria } from '../../src/almacen';
import type { Dependencias } from '../../src/dependencias';
import { prismaDePrueba } from './bd';

/** Dependencias de prueba con base real y todo lo demás simulado; se pisa lo que haga falta. */
export function depsDePrueba(sobre: Partial<Dependencias> = {}): Dependencias & {
  alertas: { asunto: string; detalle: string }[];
  encolados: { cola: string; datos: Record<string, string> }[];
  almacen: AlmacenMemoria;
} {
  const alertas: { asunto: string; detalle: string }[] = [];
  const encolados: { cola: string; datos: Record<string, string> }[] = [];
  const almacen = new AlmacenMemoria();
  return {
    prisma: prismaDePrueba(),
    reloj: () => new Date('2026-12-06T12:00:00Z'),
    llaveMaestra: randomBytes(32),
    alertar: async (asunto, detalle) => {
      alertas.push({ asunto, detalle });
    },
    umbralFolios: 20,
    almacen,
    encolar: async (cola, datos) => {
      encolados.push({ cola, datos });
    },
    // Las pruebas que llegan al SII usan `crearEscenario` (SiiFalso); acá, si algo lo toca sin querer, falla fuerte.
    clienteSii: new Proxy({}, { get: (_t, nombre) => () => { throw new Error(`clienteSii.${String(nombre)}: esta prueba no configuró un SII simulado`); } }),
    ...sobre,
    alertas,
    encolados,
  } as ReturnType<typeof depsDePrueba>;
}
