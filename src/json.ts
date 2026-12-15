import { randomUUID } from 'node:crypto';

/**
 * JSON con los bigint como NÚMERO exacto. `JSON.stringify` no sabe serializarlos y pasarlos por `Number` redondea
 * desde 2^53 (9007199254740993 saldría 9007199254740992), justo lo que un cuadre contable no puede hacer. Se marca cada
 * bigint con un texto único de esta llamada y se quitan las comillas al final; una cadena de los datos jamás puede
 * coincidir con una marca que no existía cuando se escribió. Lo usan los recibidos y el webhook de recibidos
 * (la firma del webhook se calcula sobre este mismo texto).
 */
export function jsonConBigint(valor: unknown): string {
  const marca = `bigint-${randomUUID()}:`;
  const texto = JSON.stringify(valor, (_k, v) => (typeof v === 'bigint' ? `${marca}${v}` : v));
  return texto.replace(new RegExp(`"${marca}(-?\\d+)"`, 'g'), '$1');
}
