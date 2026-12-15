// Herramienta de certificación con el SII (se corre con quien opera el servicio, al final; el set real se baja a mano y
// nunca por este script). Solo funciona con la empresa en `certificacion`.
//
// Uso (dentro del contenedor del worker, ver docs/certificacion.md):
//   node --import tsx scripts/certificacion.ts set <archivo.txt> [--receptor <rut>] [--atencion <n>] [--empresa <rut>] [--fecha AAAA-MM-DD] [--intento <n>] [--resubir | --trackid <n>]
//   node --import tsx scripts/certificacion.ts simulacion <archivo.json> [--empresa <rut>] [--resubir | --trackid <n>]
//   node --import tsx scripts/certificacion.ts estado <trackId>
//   node --import tsx scripts/certificacion.ts intercambio <EnvioDTE-del-SII.xml> <carpeta-salida> [--rechazar <folio|tipo:folio>]... [--recinto <texto>] [--ignorar-timbre] [--empresa <rut>]
//   node --import tsx scripts/certificacion.ts muestras <trackId>... <salida.pdf>
//   node --import tsx scripts/certificacion.ts libro venta <trackId>... --notificacion <n> [--periodo AAAA-MM] [--salida <archivo.xml>]
//   node --import tsx scripts/certificacion.ts libro compra <compras.json> --notificacion <n> [--periodo AAAA-MM] [--salida <archivo.xml>] [--empresa <rut>]
import 'dotenv/config';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { AlmacenR2 } from '../src/almacen';
import { decodificarSet, ErrorSet, type OpcionesSet } from '../src/certificacion/set';
import { ErrorLote, consultarLote, emitirLote, entradasDeSimulacion, exigirCertificacion, prepararSet, type DependenciasLote } from '../src/certificacion/emitir-lote';
import { ErrorIntercambio, armarIntercambio, escribirIntercambio, muestrasDeEnvios } from '../src/certificacion/intercambio';
import { ErrorLibro, libroDeCompra, libroDeVenta } from '../src/certificacion/libros';
import { config } from '../src/config';
import { prismaCompartido } from '../src/db';
import { certificadoDeEmpresa } from '../src/emision/certificados';
import { siguienteNumero } from '../src/recepcion/recibir';
import { crearAlertar } from '../src/notificaciones/alertas';
import { normalizarRut, rutValido } from '../src/rut';
import { aIso88591 } from '../src/sii/codificacion';
import { ErrorSii } from '../src/sii/errores';
import { clienteSiiReal } from '../src/trabajos/dependencias';

const USO = `Uso:
  certificacion.ts set <archivo.txt> [--receptor <rut>] [--atencion <n>] [--empresa <rut>] [--fecha AAAA-MM-DD] [--intento <n>] [--resubir | --trackid <n>]
  certificacion.ts simulacion <archivo.json> [--empresa <rut>] [--resubir | --trackid <n>]
  certificacion.ts estado <trackId>
  certificacion.ts intercambio <EnvioDTE-del-SII.xml> <carpeta-salida> [--rechazar <folio|tipo:folio>]... [--recinto <texto>] [--ignorar-timbre] [--empresa <rut>]
  certificacion.ts muestras <trackId>... <salida.pdf>
  certificacion.ts libro venta <trackId>... --notificacion <n> [--periodo AAAA-MM] [--salida <archivo.xml>]
  certificacion.ts libro compra <compras.json> --notificacion <n> [--periodo AAAA-MM] [--salida <archivo.xml>] [--empresa <rut>]`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    receptor: { type: 'string' },
    atencion: { type: 'string' },
    empresa: { type: 'string' },
    resubir: { type: 'boolean', default: false },
    fecha: { type: 'string' },
    intento: { type: 'string' },
    trackid: { type: 'string' },
    rechazar: { type: 'string', multiple: true },
    recinto: { type: 'string' },
    'ignorar-timbre': { type: 'boolean', default: false },
    periodo: { type: 'string' },
    notificacion: { type: 'string' },
    salida: { type: 'string' },
  },
});
const [subcomando, argumento] = positionals;
const argumentosOk =
  (['set', 'simulacion', 'estado'].includes(subcomando ?? '') && Boolean(argumento)) ||
  (subcomando === 'intercambio' && positionals.length === 3) ||
  (subcomando === 'muestras' && positionals.length >= 3) ||
  (subcomando === 'libro' && ['venta', 'compra'].includes(argumento ?? '') && positionals.length >= 3 && (argumento === 'venta' || positionals.length === 3));
if (!argumentosOk) {
  console.error(USO);
  process.exit(1);
}

const prisma = prismaCompartido();
const llaveMaestra = Buffer.from(config.LLAVE_MAESTRA, 'base64');
const deps: DependenciasLote = {
  prisma,
  reloj: () => new Date(),
  llaveMaestra,
  // Sin Graph en el script: las alertas van al log (ver crearAlertar).
  alertar: crearAlertar(undefined, undefined),
  almacen: AlmacenR2.desdeConfig(config),
  clienteSii: clienteSiiReal,
};

let codigo = 0;
try {
  if (subcomando === 'estado') {
    const r = await consultarLote(deps, argumento);
    console.log(`Envío ${r.trackId}: ${r.estado} — ${r.detalle} (${r.documentos} documentos)`);
  } else if (subcomando === 'intercambio') {
    const empresa = await elegirEmpresa(values.empresa);
    exigirCertificacion(empresa);
    const [, archivo, carpeta] = positionals;
    const r = await armarIntercambio(readFileSync(archivo), {
      receptor: { rut: empresa.rut, correo: empresa.correoIntercambio },
      cert: certificadoDeEmpresa(empresa, llaveMaestra),
      ahora: new Date(),
      // IdRespuesta y CodEnvio salen de la misma secuencia que usa la recepción real: nunca se repiten.
      siguienteNumero: () => siguienteNumero(prisma),
      nombreArchivo: basename(archivo),
      recinto: values.recinto ?? empresa.direccion,
      rechazar: values.rechazar,
      // Los DTE de prueba del SII traen un timbre que no verifica: ver OpcionesIntercambio.ignorarTimbre.
      ignorarTimbre: values['ignorar-timbre'],
    });
    const escritos = await escribirIntercambio(r, carpeta);
    for (const d of r.resumen) {
      const estado = d.estado === null ? 'sin resultado' : d.estado === 0 ? 'aceptado' : 'RECHAZADO';
      console.log(`  DTE ${d.tipo}-${d.folio}: recepción ${d.recepcion}, ${estado}`);
    }
    for (const a of r.advertencias) console.warn(`aviso: ${a}`);
    console.log(`Escritos en ${carpeta}: ${escritos.join(', ')}`);
    if (!r.envioConforme || r.motivo) {
      console.error(`El envío no quedó conforme: ${r.motivo ?? 'revisar los códigos de arriba'}. Solo se escribió lo que corresponde; no subir el resto.`);
      codigo = 1;
    }
  } else if (subcomando === 'muestras') {
    const salida = positionals[positionals.length - 1];
    const pdf = await muestrasDeEnvios(deps, positionals.slice(1, -1));
    writeFileSync(salida, pdf);
    console.log(`Muestras impresas en ${salida} (${pdf.length} bytes).`);
  } else if (subcomando === 'libro') {
    // Sin --periodo se toma el mes de las fechas de los documentos; con más de un mes se exige --periodo.
    const periodo = values.periodo;
    const folioNotificacion = values.notificacion ? Number(values.notificacion) : undefined;
    if (values.notificacion && !Number.isInteger(folioNotificacion)) throw new ErrorLibro(`--notificacion inválido: ${values.notificacion}`);
    let xml: string;
    if (argumento === 'venta') {
      xml = await libroDeVenta(deps, positionals.slice(2), periodo, { folioNotificacion });
    } else {
      const empresa = await elegirEmpresa(values.empresa);
      exigirCertificacion(empresa);
      xml = libroDeCompra(deps, empresa, JSON.parse(readFileSync(positionals[2], 'utf8')), periodo, { folioNotificacion });
    }
    const salida = values.salida ?? `libro-${argumento === 'venta' ? 'ventas' : 'compras'}-${/<PeriodoTributario>([^<]*)</.exec(xml)![1]}.xml`;
    // ISO-8859-1: la codificación que declara el XML y con la que se firmó.
    writeFileSync(salida, aIso88591(xml));
    console.log(`Libro de ${argumento === 'venta' ? 'ventas' : 'compras'}${periodo ? ` ${periodo}` : ''} escrito en ${salida}.`);
  } else {
    const empresa = await elegirEmpresa(values.empresa);
    exigirCertificacion(empresa);
    let lote;
    if (subcomando === 'set') {
      const p = await prepararSet(deps, empresa, decodificarSet(readFileSync(argumento)), {
        // El set no nombra al receptor: por defecto es la propia empresa (VERIFICAR con el set real), o el RUT pedido.
        receptor: receptorDe(empresa, values.receptor),
        fecha: values.fecha,
        atencion: values.atencion,
        intento: values.intento ? Number(values.intento) : undefined,
      });
      for (const a of p.advertencias) console.warn(`aviso: ${a}`);
      lote = p;
      console.log(`Set ${lote.setId}: ${lote.entradas.length} casos, fecha de emisión ${p.fechaEmision}${p.fechaReutilizada ? ' (la del lote ya emitido)' : ''}`);
    } else {
      lote = entradasDeSimulacion(JSON.parse(readFileSync(argumento, 'utf8')));
      console.log(`Simulación ${lote.setId}: ${lote.entradas.length} documentos`);
    }
    const r = await emitirLote(deps, empresa, lote.entradas, { setId: lote.setId, resubir: values.resubir, trackId: values.trackid });
    for (const d of r.documentos) console.log(`  caso ${d.caso}: tipo ${d.tipo} folio ${d.folio} (documento ${d.documentoId})`);
    console.log(r.yaEnviado ? `El envío ya estaba subido: trackId ${r.trackId} (no se subió de nuevo).` : values.trackid ? `trackId ${r.trackId} anotado en el envío (no se subió nada).` : `Envío subido: trackId ${r.trackId}.`);
    console.log(`Consultar el resultado: certificacion.ts estado ${r.trackId}`);
  }
} catch (e) {
  // Nunca se imprime la pila completa de un error de certificado o de CAF: solo el mensaje.
  if (e instanceof ErrorLote || e instanceof ErrorSet || e instanceof ErrorSii || e instanceof ErrorIntercambio || e instanceof ErrorLibro) console.error(e.message);
  else console.error(`error inesperado: ${e instanceof Error ? e.message : String(e)}`);
  codigo = 1;
} finally {
  await prisma.$disconnect();
}
process.exit(codigo);

async function elegirEmpresa(rut?: string) {
  if (rut) {
    if (!rutValido(rut)) throw new ErrorLote(`RUT inválido: ${rut}`);
    const e = await prisma.empresa.findUnique({ where: { rut: normalizarRut(rut) } });
    if (!e) throw new ErrorLote(`no existe la empresa ${rut}`);
    return e;
  }
  const todas = await prisma.empresa.findMany();
  if (todas.length !== 1) throw new ErrorLote(`hay ${todas.length} empresas: indicar cuál con --empresa <rut>`);
  return todas[0];
}

function receptorDe(empresa: Awaited<ReturnType<typeof elegirEmpresa>>, rut?: string): NonNullable<OpcionesSet['receptor']> {
  if (rut) {
    if (!rutValido(rut)) throw new ErrorLote(`RUT del receptor inválido: ${rut}`);
    return { rut: normalizarRut(rut), razonSocial: 'Receptor de pruebas de certificación', giro: 'Comercio', direccion: 'Av. Libertador Bernardo OHiggins 1000', comuna: 'Santiago', ciudad: 'Santiago' };
  }
  return { rut: empresa.rut, razonSocial: empresa.razonSocial, giro: empresa.giro.slice(0, 40), direccion: empresa.direccion, comuna: empresa.comuna, ciudad: empresa.ciudad };
}
