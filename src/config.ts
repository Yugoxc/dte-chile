import { z } from 'zod';

// Valida el entorno una sola vez y falla temprano con un mensaje claro: es
// mejor que el proceso no arranque a que emita con una llave mal puesta.
/** Casilla que recibe todo lo que en certificación saldría a un tercero (intercambio y PDF del documento). */
export const CORREO_PRUEBAS_POR_DEFECTO = 'dte@ejemplo.cl';

const esquema = z.object({
  DATABASE_URL: z.string().min(1),
  // 32 bytes en base64: la llave de AES-256-GCM para certificado y CAF.
  LLAVE_MAESTRA: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'LLAVE_MAESTRA debe ser de 32 bytes en base64'),
  PUERTO: z.coerce.number().int().positive().default(3000),
  R2_ENDPOINT: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().default('documentos-dte'),
  GRAPH_TENANT_ID: z.string().optional(),
  GRAPH_CLIENT_ID: z.string().optional(),
  GRAPH_CLIENT_SECRET: z.string().optional(),
  CORREO_REMITENTE: z.string().default('dte@ejemplo.cl'),
  // Buzón que se lee para recibir DTE de proveedores (permiso Mail.Read de aplicación, acotado a este buzón).
  BUZON_RECEPCION: z.string().default('dte@ejemplo.cl'),
  // Desde cuándo se lee el buzón la primera vez (ISO, p. ej. 2026-12-07). Sin él, desde el arranque del worker: una activación
  // nueva no responde a un mes de historia. SOLO vale en la primera vuelta (sin correos revisados); después la ventana la fija el último.
  BUZON_DESDE: z
    .string()
    .optional()
    .refine((v) => v === undefined || v === '' || !Number.isNaN(new Date(v).getTime()), 'BUZON_DESDE debe ser una fecha ISO (AAAA-MM-DD o con hora)'),
  CORREO_ALERTAS: z.string().optional(),
  // En certificación el intercambio y el correo de contacto de cada documento van SOLO acá: el directorio de maullin lista
  // casillas de empresas reales y un documento de prueba (NroResol 0) no debe llegarles.
  CORREO_PRUEBAS: z.string().default(CORREO_PRUEBAS_POR_DEFECTO),
  UMBRAL_FOLIOS: z.coerce.number().int().nonnegative().default(20),
});

export type Config = z.infer<typeof esquema>;

export function cargarConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = esquema.safeParse(env);
  if (!r.success) {
    // Solo los nombres de los campos: nunca el valor (puede ser un secreto).
    const campos = r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Configuración inválida: ${campos}`);
  }
  return r.data;
}

let memo: Config | undefined;

// Perezoso: importar este módulo en pruebas o scripts no debe exigir el entorno
// completo hasta que alguien lea un valor.
export const config: Config = new Proxy({} as Config, {
  get(_t, prop: string) {
    memo ??= cargarConfig();
    return memo[prop as keyof Config];
  },
});
