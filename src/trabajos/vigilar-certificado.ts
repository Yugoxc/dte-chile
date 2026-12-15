import type { Dependencias } from '../dependencias';

const UMBRAL_DIAS = 30;

/** Revisa el vencimiento del certificado de cada empresa y avisa cuando faltan 30 días o menos (corre una vez al día). */
export async function vigilarCertificado(deps: Pick<Dependencias, 'prisma' | 'reloj' | 'alertar'>): Promise<number> {
  const ahora = deps.reloj();
  const empresas = await deps.prisma.empresa.findMany({ select: { rut: true, certificadoVenceEl: true } });
  let avisos = 0;
  for (const e of empresas) {
    const dias = Math.floor((e.certificadoVenceEl.getTime() - ahora.getTime()) / 86_400_000);
    if (dias > UMBRAL_DIAS) continue;
    avisos++;
    await deps.alertar(
      dias < 0 ? 'Certificado vencido' : 'Certificado por vencer',
      dias < 0
        ? `El certificado de ${e.rut} venció hace ${-dias} día(s): no se puede firmar ni emitir. Renovarlo y cargarlo de nuevo.`
        : `El certificado de ${e.rut} vence en ${dias} día(s). Renovarlo y cargarlo con scripts/cargar-empresa.ts antes de esa fecha.`,
    );
  }
  return avisos;
}
