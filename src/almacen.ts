import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

// Almacén de XML y PDF (obligación legal: 6 años). En producción es un bucket R2
// privado; en pruebas, memoria. Las claves son rutas tipo emitidos/<rut>/<ambiente>/<tipo>/<folio>.xml.
export interface Almacen {
  guardar(clave: string, datos: Buffer, tipoContenido?: string): Promise<void>;
  /** null si no existe. */
  leer(clave: string): Promise<Buffer | null>;
}

export class AlmacenMemoria implements Almacen {
  readonly objetos = new Map<string, Buffer>();
  async guardar(clave: string, datos: Buffer): Promise<void> {
    this.objetos.set(clave, Buffer.from(datos));
  }
  async leer(clave: string): Promise<Buffer | null> {
    return this.objetos.get(clave) ?? null;
  }
}

export class AlmacenR2 implements Almacen {
  constructor(
    private readonly cliente: Pick<S3Client, 'send'>,
    private readonly bucket: string,
  ) {}

  static desdeConfig(c: { R2_ENDPOINT?: string; R2_ACCESS_KEY_ID?: string; R2_SECRET_ACCESS_KEY?: string; R2_BUCKET: string }): AlmacenR2 {
    if (!c.R2_ENDPOINT || !c.R2_ACCESS_KEY_ID || !c.R2_SECRET_ACCESS_KEY) throw new Error('Falta la configuración de R2 (R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)');
    const cliente = new S3Client({
      region: 'auto',
      endpoint: c.R2_ENDPOINT,
      credentials: { accessKeyId: c.R2_ACCESS_KEY_ID, secretAccessKey: c.R2_SECRET_ACCESS_KEY },
    });
    return new AlmacenR2(cliente, c.R2_BUCKET);
  }

  async guardar(clave: string, datos: Buffer, tipoContenido = 'application/octet-stream'): Promise<void> {
    await this.cliente.send(new PutObjectCommand({ Bucket: this.bucket, Key: clave, Body: datos, ContentType: tipoContenido }));
  }

  async leer(clave: string): Promise<Buffer | null> {
    try {
      const r = await this.cliente.send(new GetObjectCommand({ Bucket: this.bucket, Key: clave }));
      const bytes = await r.Body?.transformToByteArray();
      return bytes ? Buffer.from(bytes) : null;
    } catch (e) {
      if ((e as { name?: string }).name === 'NoSuchKey') return null;
      throw e;
    }
  }
}
