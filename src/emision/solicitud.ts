import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { EntradaDocumento } from '../sii/dte';

const fecha = z.string();
const opt = z.string().optional();

export const esquemaSolicitud = z.object({
  tipo: z.union([z.literal(33), z.literal(34), z.literal(46), z.literal(56), z.literal(61)]),
  fechaEmision: fecha,
  receptor: z.object({
    rut: z.string(),
    razonSocial: z.string(),
    giro: opt,
    direccion: opt,
    comuna: opt,
    ciudad: opt,
    correoContacto: opt,
  }),
  items: z
    .array(
      z.object({
        nombre: z.string(),
        descripcion: opt,
        cantidad: z.number(),
        precioUnitario: z.number(),
        exento: z.boolean().optional(),
        descuentoPorcentaje: z.number().optional(),
        unidad: opt,
      }),
    )
    .min(1)
    .max(60),
  descuentoGlobal: z.object({ tipo: z.enum(['porcentaje', 'monto']), valor: z.number() }).optional(),
  referencias: z
    .array(
      z.object({
        tipoDoc: z.union([z.number().int(), z.literal('SET')]),
        folio: z.string(),
        fecha,
        codigo: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
        razon: z.string(),
      }),
    )
    .optional(),
  formaPago: z.union([z.literal(1), z.literal(2)]).optional(),
  retencionIvaTotal: z.boolean().optional(),
  totalEsperado: z.number().int().optional(),
});

export type Solicitud = z.infer<typeof esquemaSolicitud>;

/** Separa lo que va al XML de lo que solo sirve para validar. */
export function entradaDeSolicitud(s: Solicitud): EntradaDocumento {
  const { totalEsperado: _omitido, ...entrada } = s;
  return entrada as EntradaDocumento;
}

function canonico(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonico);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, canonico(x)]),
    );
  }
  return v;
}

/**
 * Huella estable del cuerpo Y de la empresa emisora: misma clave de idempotencia con otra huella
 * es un conflicto. El RUT va en la huella porque el mismo cuerpo enviado a otra empresa es otra
 * solicitud (y la clave es única por servicio + empresa).
 */
export function huellaDeSolicitud(s: Solicitud, rutEmpresa: string): string {
  return createHash('sha256').update(JSON.stringify({ empresa: rutEmpresa, solicitud: canonico(s) })).digest('hex');
}
