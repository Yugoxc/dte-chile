/** Error del SII o de la red hacia el SII. `reintentable` decide si el worker lo vuelve a intentar. */
export class ErrorSii extends Error {
  constructor(
    mensaje: string,
    public readonly codigo: string,
    public readonly reintentable: boolean,
    /**
     * El código del SII que originó el error aún no está confirmado contra respuestas reales (VERIFICAR): quien lo
     * consuma no debe tomarlo como veredicto final sino pedir confirmación humana.
     */
    public readonly provisional: boolean = false,
  ) {
    super(mensaje);
    this.name = 'ErrorSii';
  }
}
