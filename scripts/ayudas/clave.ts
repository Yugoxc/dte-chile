import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

/** Pide un texto por la terminal sin mostrarlo (claves). Si no hay TTY lee una línea de stdin. */
export function pedirClave(pregunta: string): Promise<string> {
  return new Promise((resolve) => {
    let mudo = false;
    const salida = new Writable({
      write(chunk, _enc, cb) {
        if (!mudo) process.stdout.write(chunk);
        cb();
      },
    });
    const rl = createInterface({ input: process.stdin, output: salida, terminal: process.stdin.isTTY });
    process.stdout.write(pregunta);
    mudo = true;
    rl.question('', (r) => {
      rl.close();
      process.stdout.write('\n');
      resolve(r);
    });
  });
}
