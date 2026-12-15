import type { Empresa } from '../generated/prisma/client';
import { descifrar, descifrarTexto } from '../seguridad/cifrado';
import { leerPfx, type Certificado } from '../sii/certificado';

/** Abre el certificado guardado cifrado. El resultado vive solo en memoria del proceso. */
export function certificadoDeEmpresa(empresa: Pick<Empresa, 'certificadoCifrado' | 'certificadoClaveCifrada'>, llaveMaestra: Buffer): Certificado {
  return leerPfx(descifrar(empresa.certificadoCifrado, llaveMaestra), descifrarTexto(empresa.certificadoClaveCifrada, llaveMaestra));
}
