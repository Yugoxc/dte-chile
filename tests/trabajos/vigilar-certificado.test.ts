import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { vigilarCertificado } from '../../src/trabajos/vigilar-certificado';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
after(() => prisma.$disconnect());

const AHORA = new Date('2026-12-06T12:00:00Z');
const dia = 86_400_000;

async function empresaQueVence(enMs: number) {
  await prisma.empresa.create({
    data: {
      rut: '76222222-1', razonSocial: 'Empresa de Prueba SpA', giro: 'x', acteco: [620100], direccion: 'x', comuna: 'x', ciudad: 'x', correoIntercambio: 'a@b.cl',
      resolucionNumero: 0, resolucionFecha: new Date('2026-12-01'), certificadoCifrado: 'x', certificadoClaveCifrada: 'x', certificadoVenceEl: new Date(AHORA.getTime() + enMs),
    },
  });
}
const correr = async () => {
  const alertas: string[] = [];
  const n = await vigilarCertificado({ prisma, reloj: () => AHORA, alertar: async (a, d) => void alertas.push(`${a}: ${d}`) });
  return { n, alertas };
};

test('con 30 días exactos avisa', async () => {
  await empresaQueVence(30 * dia);
  const { n, alertas } = await correr();
  assert.equal(n, 1);
  assert.match(alertas[0], /por vencer.*76222222-1.*30 día/);
});

test('con 31 días no hace nada', async () => {
  await empresaQueVence(31 * dia);
  const { n, alertas } = await correr();
  assert.equal(n, 0);
  assert.deepEqual(alertas, []);
});

test('vencido avisa distinto', async () => {
  await empresaQueVence(-3 * dia);
  const { alertas } = await correr();
  assert.match(alertas[0], /^Certificado vencido/);
});
