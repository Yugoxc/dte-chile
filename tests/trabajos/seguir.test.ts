import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { emitir } from '../../src/trabajos/emitir';
import { recogerPendientes } from '../../src/trabajos/registro';
import { registrarFalloInesperado } from '../../src/trabajos/alertas-documento';
import { MAX_INTENTOS_ENTREGA, entregarDocumento } from '../../src/trabajos/entregar';
import { esperaSeguimiento, seguir } from '../../src/trabajos/seguir';
import { ErrorSii } from '../../src/sii/errores';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { crearEscenario, type EscenarioWorker } from '../ayudas/escenario';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
let e: EscenarioWorker;
after(async () => {
  await prisma.$disconnect();
  await e?.deps.prisma.$disconnect();
});

async function enviado() {
  e = await crearEscenario();
  await emitir(e.deps, e.documento.id);
  e.deps.encolados.length = 0;
  return (await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).envioId!;
}

test('«en proceso» se reprograma con 1, 2, 5, 15, 15 min hasta un estado final', async () => {
  const envioId = await enviado();
  const proceso = { estado: 'en_proceso' as const, detalle: 'Envio en Proceso' };
  e.sii.guionEnvio = [proceso, proceso, proceso, proceso, proceso, { estado: 'aceptado', detalle: 'ok' }];
  const esperas: (number | undefined)[] = [];
  e.deps.encolar = async (cola, _d, o) => {
    if (cola === 'seguir') esperas.push(o?.esperaSegundos);
  };
  for (let i = 0; i < 6; i++) await seguir(e.deps, envioId);
  assert.deepEqual(esperas, [60, 120, 300, 900, 900]);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'aceptado');
  assert.deepEqual([1, 2, 3, 4, 5].map(esperaSeguimiento), [60, 120, 300, 900, 900]);
  // Estado final: ya no hace nada si se vuelve a llamar.
  const antes = e.notificados.length;
  await seguir(e.deps, envioId);
  assert.equal(e.notificados.length, antes);
});

test('rechazado: guarda estado y detalle, alerta y notifica; no entrega', async () => {
  const envioId = await enviado();
  e.sii.guionEnvio = [{ estado: 'rechazado', detalle: 'envío procesado: informados 1, aceptados 0, rechazados 1, reparos 0' }];
  await seguir(e.deps, envioId);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'rechazado');
  assert.match(doc.detalleEstado!, /rechazados 1/);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].asunto, /rechazado/);
  assert.ok(e.notificados.includes(doc.id));
  assert.deepEqual(e.entregados, []);
});

test('aceptado con reparos: alerta, entrega y notifica', async () => {
  const envioId = await enviado();
  e.sii.guionEnvio = [{ estado: 'aceptado_con_reparos', detalle: 'reparos 1' }];
  await seguir(e.deps, envioId);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'aceptado_con_reparos');
  assert.equal(e.deps.alertas.length, 1);
  assert.deepEqual(e.entregados, [e.documento.id]);
});

test('si la entrega (PDF/correo) falla, el documento queda aceptado y se avisa', async () => {
  const envioId = await enviado();
  e.deps.entregar = async () => {
    throw new Error('Graph caído');
  };
  await seguir(e.deps, envioId);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'aceptado');
  assert.match(e.deps.alertas[0].asunto, /entrega/);
});

test('el SII no responde: reintenta; error de token invalida el token', async () => {
  const envioId = await enviado();
  e.sii.guionEnvio = [new ErrorSii('HTTP 503', 'HTTP_503', true), new ErrorSii('token rechazado por el SII (002)', 'TOKEN_002', true)];
  await seguir(e.deps, envioId);
  await seguir(e.deps, envioId);
  assert.equal(e.deps.encolados.filter((x) => x.cola === 'seguir').length, 2);
  assert.equal(e.sii.tokensInvalidados, 1);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'enviado');
});

test('«en proceso» después de 24 horas alerta una vez', async () => {
  const envioId = await enviado();
  e.sii.guionEnvio = [{ estado: 'en_proceso', detalle: 'PDR' }, { estado: 'en_proceso', detalle: 'PDR' }];
  e.deps.reloj = () => new Date('2026-12-07T12:00:01Z');
  await seguir(e.deps, envioId);
  await seguir(e.deps, envioId);
  assert.equal(e.deps.alertas.length, 1);
});

test('un estado desconocido pasa el documento a revisión: alerta al tiro, avisa y NO se sigue consultando', async () => {
  const envioId = await enviado();
  e.sii.guionEnvio = [new ErrorSii('estado de envío no reconocido «PRD»', 'PRD', false)];
  await seguir(e.deps, envioId);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'revision');
  assert.match(doc.detalleEstado!, /no reconocido/);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].asunto, /revisión/i);
  assert.equal(e.deps.encolados.filter((x) => x.cola === 'seguir').length, 0, 'sin consulta horaria eterna');
  assert.ok(e.notificados.includes(doc.id));
  // Y no lo recoge el barrido ni lo reabre un seguir suelto.
  await seguir(e.deps, envioId);
  assert.equal(e.deps.alertas.length, 1);
});

test('DNK (recibido pero con datos que no coinciden) es revisión con alerta, no un rechazo final', async () => {
  const envioId = await enviado();
  await prisma.envio.update({ where: { id: envioId }, data: { trackId: null } });
  e.sii.guionDte = [{ codigo: 'DNK', glosa: 'Documento Recibido por el SII pero Datos NO Coinciden' }];
  await seguir(e.deps, envioId);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'revision');
  assert.equal(e.deps.alertas.length, 1);
  assert.match(doc.detalleEstado!, /DNK/);
});

test('una alerta de un tipo no silencia a otra del mismo documento', async () => {
  const envioId = await enviado();
  // El documento ya había avisado por «envío lento»: un estado desconocido igual debe alertar.
  await prisma.documento.update({ where: { id: e.documento.id }, data: { alertas: { envio_lento: '2026-12-06T00:00:00.000Z' } } });
  e.sii.guionEnvio = [new ErrorSii('estado de envío no reconocido «XYZ»', 'XYZ', false)];
  await seguir(e.deps, envioId);
  assert.equal(e.deps.alertas.length, 1);
  const alertas = (await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).alertas as Record<string, string>;
  assert.deepEqual(Object.keys(alertas).sort(), ['envio_lento', 'estado_desconocido']);
});

test('el barrido no recoge documentos en revisión', async () => {
  await enviado();
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'revision' } });
  await prisma.$executeRawUnsafe(`UPDATE "Documento" SET "actualizadoEl" = $1`, new Date('2026-12-06T11:00:00Z'));
  assert.equal(await recogerPendientes(e.deps), 0);
});

test('un fallo inesperado al seguir se cuenta; al 5.º seguido el documento pasa a revisión con alerta única', async () => {
  const envioId = await enviado();
  e.deps.clienteSii.consultarEnvio = async () => {
    throw new TypeError('boom interno');
  };
  for (let i = 1; i <= 4; i++) {
    await assert.rejects(seguir(e.deps, envioId), /boom/);
    assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).fallosInesperados, i);
  }
  await seguir(e.deps, envioId);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'revision');
  assert.equal(e.deps.alertas.length, 1);
  assert.equal(e.deps.encolados.filter((x) => x.cola === 'seguir').length, 4);
});

test('antes de marcar rechazado se confirma con consultarDte: si el SII lo tiene aceptado (envío duplicado), queda aceptado', async () => {
  const envioId = await enviado();
  await prisma.envio.update({ where: { id: envioId }, data: { trackIds: ['999', '1000'] } });
  e.sii.guionEnvio = [{ estado: 'rechazado', detalle: 'envío procesado: informados 1, aceptados 0, rechazados 1, reparos 0' }];
  e.sii.guionDte = [{ codigo: 'DOK', glosa: 'Documento Recibido por el SII' }];
  await seguir(e.deps, envioId);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'aceptado');
  assert.match(doc.detalleEstado!, /otro envío|ya lo tiene/i);
  assert.deepEqual(e.entregados, [doc.id]);
  assert.equal(e.deps.alertas.length, 0, 'un envío rechazado por duplicado con el documento aceptado no es un rechazo');
});

test('si consultarDte confirma que no está aceptado (FAU), el rechazo es final', async () => {
  const envioId = await enviado();
  e.sii.guionEnvio = [{ estado: 'rechazado', detalle: 'rechazado' }];
  await seguir(e.deps, envioId);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'rechazado');
  assert.equal(e.sii.consultasDte, 1);
});

test('si la confirmación del rechazo falla (SII caído), no se finaliza: se reprograma', async () => {
  const envioId = await enviado();
  e.sii.guionEnvio = [{ estado: 'rechazado', detalle: 'rechazado' }];
  e.sii.guionDte = [new ErrorSii('HTTP 503', 'HTTP_503', true)];
  await seguir(e.deps, envioId);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'enviado');
  assert.equal(e.deps.encolados.filter((x) => x.cola === 'seguir').length, 1);
  assert.equal(e.deps.alertas.length, 0);
});

test('la confirmación del rechazo con DNK deja el documento en revisión', async () => {
  const envioId = await enviado();
  e.sii.guionEnvio = [{ estado: 'rechazado', detalle: 'rechazado' }];
  e.sii.guionDte = [{ codigo: 'DNK', glosa: 'datos no coinciden' }];
  await seguir(e.deps, envioId);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'revision');
});

// ── Entrega con reintento ──
test('la entrega que falla se reintenta en un trabajo propio con espera; el documento sigue aceptado y se avisa una vez', async () => {
  const envioId = await enviado();
  e.deps.entregar = async () => {
    throw new Error('Graph caído');
  };
  await seguir(e.deps, envioId);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'aceptado');
  assert.equal(doc.entregadoEl, null);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].asunto, /entrega/i);
  const reintento = e.deps.encolados.filter((x) => x.cola === 'entregar');
  assert.deepEqual(reintento, [{ cola: 'entregar', datos: { documentoId: doc.id, intento: '2' } }]);
});

test('entregarDocumento: éxito marca entregadoEl y no vuelve a mandar nada; cada fallo sube la espera y al tope se alerta', async () => {
  const envioId = await enviado();
  const esperas: (number | undefined)[] = [];
  e.deps.encolar = async (cola, _d, o) => {
    if (cola === 'entregar') esperas.push(o?.esperaSegundos);
  };
  let llamadas = 0;
  let falla = true;
  e.deps.entregar = async () => {
    llamadas++;
    if (falla) throw new Error('sin correo');
  };
  await seguir(e.deps, envioId);
  for (let intento = 2; intento <= MAX_INTENTOS_ENTREGA - 1; intento++) await entregarDocumento(e.deps, e.documento.id, intento);
  assert.deepEqual(esperas, [300, 900, 1800, 3600, 10800, 21600, 21600]);
  assert.equal(e.deps.alertas.length, 1, 'un solo aviso de fallo mientras reintenta');
  // El último intento permitido agota: alerta final y no se agenda más.
  await entregarDocumento(e.deps, e.documento.id, MAX_INTENTOS_ENTREGA);
  assert.equal(esperas.length, 7);
  assert.equal(e.deps.alertas.length, 2);
  assert.match(e.deps.alertas[1].asunto, /agotó|agotada/i);

  falla = false;
  const antes = llamadas;
  await entregarDocumento(e.deps, e.documento.id, 1);
  assert.equal(llamadas, antes + 1);
  assert.ok((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).entregadoEl);
  await entregarDocumento(e.deps, e.documento.id, 1);
  assert.equal(llamadas, antes + 1, 'ya entregado: no repite el correo');
});

test('al aceptarse y entregarse queda entregadoEl', async () => {
  const envioId = await enviado();
  await seguir(e.deps, envioId);
  assert.ok((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).entregadoEl);
});

test('el barrido recoge un documento aceptado cuya entrega se perdió (y no uno agotado ni uno con reintento agendado)', async () => {
  const envioId = await enviado();
  await seguir(e.deps, envioId);
  await prisma.documento.update({ where: { id: e.documento.id }, data: { entregadoEl: null } });
  const viejo = new Date('2026-12-06T11:00:00Z');
  const envejecer = () => prisma.$executeRawUnsafe(`UPDATE "Documento" SET "actualizadoEl" = $1`, viejo);
  await envejecer();
  e.deps.encolados.length = 0;
  assert.equal(await recogerPendientes(e.deps), 1);
  assert.deepEqual(e.deps.encolados, [{ cola: 'entregar', datos: { documentoId: e.documento.id, intento: '1' } }]);

  await prisma.documento.update({ where: { id: e.documento.id }, data: { reintentoEl: new Date('2026-12-06T13:00:00Z') } });
  await envejecer();
  assert.equal(await recogerPendientes(e.deps), 0, 'tiene un reintento agendado a futuro');

  await prisma.documento.update({ where: { id: e.documento.id }, data: { reintentoEl: null, alertas: { entrega_agotada: '2026-12-06T10:00:00.000Z' } } });
  await envejecer();
  assert.equal(await recogerPendientes(e.deps), 0, 'agotado: no se insiste');
});

test('la confirmación del rechazo con un código que no es ni «no recibido» ni «aceptado» (p. ej. AND) va a revisión, no a rechazado final', async () => {
  const envioId = await enviado();
  e.sii.guionEnvio = [{ estado: 'rechazado', detalle: 'rechazado' }];
  e.sii.guionDte = [{ codigo: 'AND', glosa: 'Existe Nota de Debito que Anula Documento' }];
  await seguir(e.deps, envioId);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'revision');
});

test('un error de autenticación del SII (no reintentable por sí mismo) no deja el documento en revisión: se reintenta y se avisa', async () => {
  const envioId = await enviado();
  e.sii.obtenerToken = async () => {
    throw new ErrorSii('el SII rechazó la autenticación (estado 12) certificado no autorizado', '12', false);
  };
  await seguir(e.deps, envioId);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'enviado');
  assert.equal(e.deps.encolados.filter((x) => x.cola === 'seguir').length, 1);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].asunto, /autenticar/i);
});

test('un fallo inesperado DESPUÉS de que el documento avanzó no lo revierte a error ni pisa su detalle', async () => {
  const envioId = await enviado();
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  await prisma.documento.update({ where: { id: doc.id }, data: { estado: 'aceptado', detalleEstado: 'ok del SII', fallosInesperados: 4 } });
  await registrarFalloInesperado(e.deps, 'seguir', doc.id, { envioId }, new Error('boom'), esperaSeguimiento);
  const fin = await prisma.documento.findUniqueOrThrow({ where: { id: doc.id } });
  assert.equal(fin.estado, 'aceptado');
  assert.equal(fin.detalleEstado, 'ok del SII');
  assert.equal(e.deps.alertas.length, 0);
});
