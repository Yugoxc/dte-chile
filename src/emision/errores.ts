/** Dato de entrada inválido: se traduce en 422 hacia quien llama, nunca se emite. */
export class ErrorEntrada extends Error {
  constructor(
    mensaje: string,
    public readonly campo?: string,
  ) {
    super(mensaje);
    this.name = 'ErrorEntrada';
  }
}
