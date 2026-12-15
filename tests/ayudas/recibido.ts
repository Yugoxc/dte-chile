import type { Prisma } from '../../src/generated/prisma/client';
import type { EscenarioWorker } from './escenario';

let contador = 0;

/** Un DTE de proveedor ya recibido (fila `Recibido`), con valores razonables que cada prueba pisa a su gusto. */
export function crearRecibido(e: EscenarioWorker, sobre: Partial<Prisma.RecibidoUncheckedCreateInput> = {}) {
  const n = ++contador;
  return e.deps.prisma.recibido.create({
    data: {
      empresaId: e.empresa.id,
      ambiente: 'certificacion',
      emisorRut: '76555444-3',
      emisorRazonSocial: 'Proveedor Ñandú Ltda',
      tipo: 33,
      folio: 1000 + n,
      fechaEmision: new Date('2026-12-01'),
      montoNeto: 100000n,
      montoExento: 0n,
      montoIva: 19000n,
      montoTotal: 119000n,
      xmlClave: `recibidos/76222222-1/76555444-3/33/${1000 + n}.xml`,
      correoId: `correo-${n}`,
      codigoRecepcion: 0,
      firmaOk: true,
      tedOk: true,
      ...sobre,
    },
  });
}
