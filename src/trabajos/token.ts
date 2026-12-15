import type { Ambiente } from '../sii/ambientes';
import type { Certificado } from '../sii/certificado';
import { ErrorSii } from '../sii/errores';
import type { DependenciasWorker } from './dependencias';

/**
 * Token del SII para los trabajos. Un rechazo de la autenticación (certificado no autorizado,
 * semilla inválida…) no es un veredicto sobre el documento: no puede dejarlo en `error` con el
 * folio ya consumido ni en `revision` como «estado desconocido». Se convierte en un error
 * REINTENTABLE con código `AUTH_…` para que el trabajo espere, avise una vez y siga cuando la
 * causa (el certificado, un permiso en el SII) se arregle.
 */
export async function tokenDelSii(deps: Pick<DependenciasWorker, 'clienteSii'>, ambiente: Ambiente, cert: Certificado): Promise<string> {
  try {
    return await deps.clienteSii.obtenerToken(ambiente, cert);
  } catch (e) {
    if (e instanceof ErrorSii && !e.reintentable) {
      throw new ErrorSii(`no se pudo autenticar con el SII: ${e.message}`, `AUTH_${e.codigo}`, true);
    }
    throw e;
  }
}

export const esErrorDeAutenticacion = (e: unknown): e is ErrorSii => e instanceof ErrorSii && e.codigo.startsWith('AUTH_');

/**
 * El servicio de aceptación y reclamo (JAX-WS) contesta un token vencido o revocado con una falla SOAP cuyo mensaje lo
 * dice («Token de sesión inválido», fixture `reclamo-fault.xml`). No tiene un código propio como el de la subida.
 * VERIFICAR: el texto exacto con una respuesta real; hoy basta que la falla SOAP mencione el token.
 */
export const esFallaDeTokenSoap = (e: unknown): boolean => e instanceof ErrorSii && e.codigo === 'SOAP_FAULT' && /\btoken\b/i.test(e.message);

/**
 * Corre una llamada al servicio de reclamos con el token de `ref`. Si el SII dice que el token no sirve, lo invalida
 * (el caché de `obtenerToken` seguiría entregando el mismo hasta que venza), pide otro, lo deja en `ref` para las
 * llamadas siguientes y reintenta UNA sola vez. Sin esto un token revocado fallaba toda llamada hasta que expiraba solo.
 */
export async function conReintentoDeToken<T>(
  deps: Pick<DependenciasWorker, 'clienteSii'>,
  ambiente: Ambiente,
  cert: Certificado,
  ref: { token: string },
  llamada: (token: string) => Promise<T>,
): Promise<T> {
  try {
    return await llamada(ref.token);
  } catch (e) {
    if (!esFallaDeTokenSoap(e)) throw e;
    deps.clienteSii.invalidarToken(ambiente, cert.rutTitular);
    ref.token = await tokenDelSii(deps, ambiente, cert);
    return llamada(ref.token);
  }
}
