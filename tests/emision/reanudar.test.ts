import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { reanudarDocumento, ErrorReanudar } from '../../src/emision/reanudar';
import { emitir } from '../../src/trabajos/emitir';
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

test('un documento en error con folio se reanuda con el MISMO folio y el MISMO XML (nunca otro folio)', async () => {
  e = await crearEscenario();
  e.sii.guionSubida = [new ErrorSii('el SII rechazó el envío (STATUS 7): esquema inválido', '7', false)];
  await emitir(e.deps, e.documento.id);
  const caido = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(caido.estado, 'error');
  assert.equal(caido.folio, 1);
  await prisma.documento.update({ where: { id: caido.id }, data: { fallosInesperados: 5 } });
  const xml = await e.deps.almacen.leer(caido.xmlClave!);
  assert.equal(e.deps.alertas.length, 1);
  e.deps.encolados.length = 0;

  const r = await reanudarDocumento(e.deps, e.documento.id, { servicioId: e.servicio.id, via: 'prueba' });
  assert.equal(r.estado, 'firmado');
  assert.deepEqual(e.deps.encolados, [{ cola: 'emitir', datos: { documentoId: e.documento.id } }]);
  assert.equal(await prisma.auditoria.count({ where: { accion: 'documento_reanudado', documentoId: e.documento.id } }), 1);

  await emitir(e.deps, e.documento.id);
  const fin = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(fin.estado, 'enviado');
  assert.equal(fin.folio, 1);
  assert.deepEqual(e.sii.subidas[1], xml, 'se subió el mismo XML');
  assert.equal((await prisma.caf.findFirstOrThrow()).siguiente, 2, 'no se consumió otro folio');
  assert.deepEqual(fin.alertas, {}, 'las alertas se reinician para que un problema nuevo vuelva a avisar');
  assert.equal(fin.fallosInesperados, 0);
});

test('solo se reanuda un documento en error y con folio', async () => {
  e = await crearEscenario();
  // Sin folio todavía (en_cola): nada que reanudar.
  await assert.rejects(reanudarDocumento(e.deps, e.documento.id), (x: unknown) => x instanceof ErrorReanudar && x.estadoHttp === 409);
  // En error pero sin folio: tampoco (habría que reservar uno, y eso no se hace acá).
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'error' } });
  await assert.rejects(reanudarDocumento(e.deps, e.documento.id), (x: unknown) => x instanceof ErrorReanudar && x.estadoHttp === 409 && /folio/.test(x.message));
  await assert.rejects(reanudarDocumento(e.deps, 'no-existe'), (x: unknown) => x instanceof ErrorReanudar && x.estadoHttp === 404);
  assert.equal((await prisma.caf.findFirstOrThrow()).siguiente, 1);
  assert.equal(e.deps.encolados.length, 0);
});

test('un documento enviado, aceptado o en revisión no se reanuda', async () => {
  e = await crearEscenario();
  await emitir(e.deps, e.documento.id);
  for (const estado of ['enviado', 'aceptado', 'revision', 'rechazado'] as const) {
    await prisma.documento.update({ where: { id: e.documento.id }, data: { estado } });
    await assert.rejects(reanudarDocumento(e.deps, e.documento.id), (x: unknown) => x instanceof ErrorReanudar && x.estadoHttp === 409, estado);
  }
});

test('en error sin XML guardado vuelve a en_cola y se rehace con el mismo folio', async () => {
  e = await crearEscenario();
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  await prisma.documento.update({ where: { id: doc.id }, data: { estado: 'error', xmlClave: null, envioId: null } });
  const r = await reanudarDocumento(e.deps, doc.id);
  assert.equal(r.estado, 'en_cola');
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: doc.id } })).folio, 1);
});
