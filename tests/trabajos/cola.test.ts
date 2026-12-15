import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { crearCola } from '../../src/cola';
import { registrarTrabajos } from '../../src/trabajos/registro';
import { URL_BD_PRUEBA, limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { crearEscenario } from '../ayudas/escenario';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
after(() => prisma.$disconnect());

// Prueba de integración con pg-boss real: confirma que el trabajo `emitir` encolado
// por la API es el que consume el worker y lleva el documento hasta «enviado».
test('un trabajo emitir encolado en pg-boss lo procesa el worker', async () => {
  const e = await crearEscenario();
  const { boss, encolar } = await crearCola(URL_BD_PRUEBA);
  try {
    e.deps.encolar = encolar;
    await registrarTrabajos(boss, e.deps);
    await encolar('emitir', { documentoId: e.documento.id });
    let estado = 'en_cola';
    for (let i = 0; i < 100 && estado !== 'enviado'; i++) {
      await new Promise((r) => setTimeout(r, 200));
      estado = (await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado;
    }
    assert.equal(estado, 'enviado');
    assert.equal(e.sii.subidas.length, 1);
  } finally {
    await boss.stop({ graceful: false, timeout: 2000 });
    await e.deps.prisma.$disconnect();
  }
});

test('un trabajo entregar encolado en pg-boss lo procesa el worker y marca la entrega', async () => {
  await limpiarBd(prisma);
  const e = await crearEscenario();
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });
  const { boss, encolar } = await crearCola(URL_BD_PRUEBA);
  try {
    e.deps.encolar = encolar;
    await registrarTrabajos(boss, e.deps);
    await encolar('entregar', { documentoId: e.documento.id, intento: '1' });
    let entregado: Date | null = null;
    for (let i = 0; i < 100 && !entregado; i++) {
      await new Promise((r) => setTimeout(r, 200));
      entregado = (await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).entregadoEl;
    }
    assert.ok(entregado);
    assert.deepEqual(e.entregados, [e.documento.id]);
  } finally {
    await boss.stop({ graceful: false, timeout: 2000 });
    await e.deps.prisma.$disconnect();
  }
});
