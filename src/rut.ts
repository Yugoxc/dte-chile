// Utilidades de RUT chileno. El formato canónico en toda la API es «12345678-9»
// (sin puntos, con guion, K en mayúscula): así lo exige el XML del SII.

/** Dígito verificador (módulo 11) de la parte numérica del RUT. */
export function dvDe(cuerpo: number | string): string {
  const digitos = String(cuerpo).split('').reverse();
  let suma = 0;
  let factor = 2;
  for (const d of digitos) {
    suma += Number(d) * factor;
    factor = factor === 7 ? 2 : factor + 1;
  }
  const resto = 11 - (suma % 11);
  if (resto === 11) return '0';
  if (resto === 10) return 'K';
  return String(resto);
}

/** Quita puntos y espacios, pone guion y K mayúscula. No valida el dígito. */
export function normalizarRut(rut: string): string {
  const limpio = rut.replace(/[.\s]/g, '').toUpperCase();
  const m = /^(\d{1,8})-?([0-9K])$/.exec(limpio);
  if (!m) throw new Error('RUT con formato inválido');
  return `${Number(m[1])}-${m[2]}`;
}

export function rutValido(rut: string): boolean {
  try {
    const n = normalizarRut(rut);
    const [cuerpo, dv] = n.split('-');
    return dvDe(cuerpo) === dv;
  } catch {
    return false;
  }
}

/** Separa «12345678-9» en cuerpo y dígito, como piden los formularios del SII. */
export function separarRut(rut: string): { cuerpo: string; dv: string } {
  const [cuerpo, dv] = normalizarRut(rut).split('-');
  return { cuerpo, dv };
}
