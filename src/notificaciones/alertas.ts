import type { EnviarCorreo } from '../correo/graph';
import type { Alertar } from '../emision/folios';

const escapar = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Alerta por correo a quien opera el sistema. Una alerta que falla no puede botar
 * el trabajo que la dispara (ya hay un problema real detrás): se deja en el log.
 * Los detalles que llegan acá no deben traer secretos; igual solo se loguea el asunto si falla el envío.
 */
export function crearAlertar(enviar: EnviarCorreo | undefined, destino: string | undefined): Alertar {
  return async (asunto, detalle) => {
    console.error(`ALERTA: ${asunto} — ${detalle}`);
    if (!enviar || !destino) return;
    try {
      await enviar({
        para: destino.split(',').map((s) => s.trim()).filter(Boolean),
        asunto: `[dte-chile] ${asunto}`,
        html: `<p><b>${escapar(asunto)}</b></p><p>${escapar(detalle)}</p>`,
      });
    } catch (e) {
      console.error(`no se pudo enviar la alerta «${asunto}»: ${e instanceof Error ? e.message : 'error'}`);
    }
  };
}
