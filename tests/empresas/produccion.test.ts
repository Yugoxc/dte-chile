import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorProduccion, pasarAProduccion, revisarProduccion } from '../../src/empresas/produccion';
import { cargarCaf } from '../../src/emision/folios';
import { reanudarDocumento } from '../../src/emision/reanudar';
import { emitir } from '../../src/trabajos/emitir';
import { ErrorSii } from '../../src/sii/errores';
import { crearCafDePrueba } from '../ayudas/caf-de-prueba';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { RUT, crearEscenario, prohibido, type EscenarioWorker } from '../ayudas/escenario';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
after(() => prisma.$disconnect());

let e: EscenarioWorker;
after(() => e?.deps.prisma.$disconnect());

const RESOLUCION = { resolucionNumero: 80, resolucionFecha: '2014-08-22' };
const TIPOS = [33, 34, 46, 56, 61];

/** Carga un CAF de producción (con folios de sobra) de cada tipo pedido. */
async function cargarCafsProduccion(esc: EscenarioWorker, tipos: number[] = TIPOS) {
  for (const tipo of tipos) {
    await cargarCaf(esc.deps.prisma, esc.empresa, crearCafDePrueba({ rut: RUT, tipo, desde: 1, hasta: 50 }), esc.deps.llaveMaestra, 'produccion', { alertar: esc.deps.alertar, umbral: 0 });
  }
}

const empresaDe = () => prisma.empresa.findUniqueOrThrow({ where: { rut: RUT } });

test('sin CAF de producción del tipo 46: la revisión lo nombra y pasarAProduccion lanza sin cambiar nada', async () => {
  e = await crearEscenario();
  await cargarCafsProduccion(e, [33, 34, 56, 61]);
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });

  const r = await revisarProduccion(e.deps, e.empresa.id);
  assert.equal(r.listo, false);
  assert.equal(r.faltas.length, 1, r.faltas.join(' | '));
  assert.match(r.faltas[0]!, /46/);
  assert.match(r.faltas[0]!, /producci[oó]n/i);

  await assert.rejects(() => pasarAProduccion(e.deps, e.empresa.id, RESOLUCION), (err: unknown) => err instanceof ErrorProduccion && /46/.test(err.message));
  const emp = await empresaDe();
  assert.equal(emp.ambiente, 'certificacion');
  assert.equal(emp.resolucionNumero, 0);
  assert.equal(emp.produccionDesde, null);
  assert.equal(await prisma.auditoria.count({ where: { accion: 'paso_a_produccion' } }), 0);
});

test('un CAF de certificación no sirve: cada tipo necesita su CAF de producción con folios', async () => {
  e = await crearEscenario(); // trae un CAF de certificación del tipo 33
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });
  const r = await revisarProduccion(e.deps, e.empresa.id);
  assert.equal(r.listo, false);
  for (const tipo of TIPOS) assert.ok(r.faltas.some((f) => f.includes(String(tipo))), `falta nombrar el tipo ${tipo}: ${r.faltas.join(' | ')}`);

  // Un CAF de producción agotado tampoco cuenta.
  await cargarCafsProduccion(e);
  await prisma.caf.updateMany({ where: { empresaId: e.empresa.id, tipo: 61, ambiente: 'produccion' }, data: { siguiente: 51 } });
  const r2 = await revisarProduccion(e.deps, e.empresa.id);
  assert.equal(r2.faltas.length, 1);
  assert.match(r2.faltas[0]!, /61/);
});

test('un documento de certificación en en_cola, firmado o enviado impide el paso; en error o aceptado no', async () => {
  e = await crearEscenario();
  await cargarCafsProduccion(e);
  assert.equal((await revisarProduccion(e.deps, e.empresa.id)).listo, false, 'el documento de la prueba está en_cola');

  for (const estado of ['firmado', 'enviado'] as const) {
    await prisma.documento.update({ where: { id: e.documento.id }, data: { estado } });
    const r = await revisarProduccion(e.deps, e.empresa.id);
    assert.equal(r.listo, false, estado);
    assert.match(r.faltas.join(' | '), /certificaci[oó]n/i);
  }
  for (const estado of ['error', 'aceptado', 'rechazado'] as const) {
    await prisma.documento.update({ where: { id: e.documento.id }, data: { estado } });
    const r = await revisarProduccion(e.deps, e.empresa.id);
    assert.equal(r.listo, true, `${estado}: ${r.faltas.join(' | ')}`);
  }
});

test('el servicio interno «certificacion» y cualquier documento de ambiente certificacion cuentan como pendientes', async () => {
  e = await crearEscenario();
  await cargarCafsProduccion(e);
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });
  assert.equal((await revisarProduccion(e.deps, e.empresa.id)).listo, true);

  // Un documento de producción pendiente NO es de certificación: no bloquea.
  const prod = await e.nuevoDocumento('prod-1', 'produccion');
  assert.equal((await revisarProduccion(e.deps, e.empresa.id)).listo, true);

  // Uno de certificación creado por el servicio interno, en cola, sí bloquea.
  const interno = await prisma.servicio.create({ data: { nombre: 'certificacion', tokenHash: 'h-cert', empresas: [RUT] } });
  await prisma.documento.update({ where: { id: prod.id }, data: { servicioId: interno.id, ambiente: 'certificacion', estado: 'en_cola' } });
  const r = await revisarProduccion(e.deps, e.empresa.id);
  assert.equal(r.listo, false);
  assert.match(r.faltas.join(' | '), /certificaci[oó]n/i);
});

test('el certificado debe vencer en más de 30 días', async () => {
  e = await crearEscenario({ venceCertificado: new Date('2027-01-05') }); // reloj de prueba: 2026-12-06 → 30 días
  await cargarCafsProduccion(e);
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });
  const corto = await revisarProduccion(e.deps, e.empresa.id);
  assert.equal(corto.listo, false);
  assert.match(corto.faltas.join(' | '), /certificado/i);

  await prisma.empresa.update({ where: { id: e.empresa.id }, data: { certificadoVenceEl: new Date('2027-01-07') } });
  assert.equal((await revisarProduccion(e.deps, e.empresa.id)).listo, true, '31 días ya alcanza');
});

test('el token se pide a palena (ambiente produccion) con el certificado de la empresa; si falla, es una falta', async () => {
  e = await crearEscenario();
  await cargarCafsProduccion(e);
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });

  e.sii.ambientes.length = 0;
  const ok = await revisarProduccion(e.deps, e.empresa.id);
  assert.equal(ok.listo, true, ok.faltas.join(' | '));
  assert.deepEqual(e.sii.ambientes, ['produccion'], 'solo un token, y de producción (palena.sii.cl), nunca de maullin');

  e.sii.obtenerToken = async () => {
    throw new ErrorSii('el SII rechazó la autenticación: certificado no autorizado', 'AUTH', false);
  };
  const mal = await revisarProduccion(e.deps, e.empresa.id);
  assert.equal(mal.listo, false);
  assert.match(mal.faltas.join(' | '), /palena\.sii\.cl/);
  assert.match(mal.faltas.join(' | '), /no autorizado/);
  await assert.rejects(() => pasarAProduccion(e.deps, e.empresa.id, RESOLUCION), ErrorProduccion);
  assert.equal((await empresaDe()).ambiente, 'certificacion');
});

test('todo listo: la empresa pasa a producción con la resolución nueva, deja auditoría y la próxima emisión usa CAF de producción y sube a palena', async () => {
  e = await crearEscenario();
  await cargarCafsProduccion(e);
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });

  await pasarAProduccion(e.deps, e.empresa.id, RESOLUCION, { via: 'prueba' });
  const emp = await empresaDe();
  assert.equal(emp.ambiente, 'produccion');
  assert.equal(emp.resolucionNumero, 80);
  assert.equal(emp.resolucionFecha.toISOString().slice(0, 10), '2014-08-22');
  assert.deepEqual(emp.produccionDesde, e.deps.reloj());
  const aud = await prisma.auditoria.findMany({ where: { accion: 'paso_a_produccion' } });
  assert.equal(aud.length, 1);
  assert.equal(aud[0]!.empresaRut, RUT);
  const datos = aud[0]!.datos as Record<string, unknown>;
  assert.equal(datos.resolucionNumero, 80);
  assert.equal(datos.via, 'prueba');
  assert.ok(!JSON.stringify(datos).toLowerCase().includes('token'));

  // La próxima emisión: el documento nace con el ambiente de la empresa (producción).
  const nuevo = await e.nuevoDocumento('clave-prod', emp.ambiente);
  e.sii.ambientes.length = 0;
  await emitir(e.deps, nuevo.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: nuevo.id }, include: { caf: true } });
  assert.equal(doc.estado, 'enviado');
  assert.equal(doc.folio, 1, 'el primer folio del CAF de producción');
  assert.equal(doc.caf!.ambiente, 'produccion');
  assert.equal(doc.xmlClave, 'emitidos/76222222-1/produccion/33/1.xml');
  assert.equal(e.sii.subidas.length, 1);
  assert.ok(e.sii.ambientes.length > 0 && e.sii.ambientes.every((a) => a === 'produccion'), e.sii.ambientes.join(','));
  // El XML subido lleva la resolución de producción.
  assert.match(e.sii.subidas[0]!.toString('latin1'), /<NroResol>80<\/NroResol>/);
  // El CAF de certificación quedó intacto.
  const cafCert = await prisma.caf.findFirstOrThrow({ where: { empresaId: e.empresa.id, tipo: 33, ambiente: 'certificacion' } });
  assert.equal(cafCert.siguiente, 1);
});

test('un documento de certificación en error que se reanuda DESPUÉS del paso sigue yendo a maullin con su CAF de certificación', async () => {
  e = await crearEscenario();
  // Se emite en certificación hasta quedar firmado (subida rechazada con 403) y luego se detiene en error.
  e.sii.guionSubida = [prohibido()];
  await emitir(e.deps, e.documento.id);
  const firmado = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(firmado.estado, 'firmado');
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'error', reintentoEl: null } });

  await cargarCafsProduccion(e);
  await pasarAProduccion(e.deps, e.empresa.id, RESOLUCION);
  assert.equal((await empresaDe()).ambiente, 'produccion');

  e.sii.ambientes.length = 0;
  await reanudarDocumento(e.deps, e.documento.id, { via: 'prueba' });
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id }, include: { caf: true } });
  assert.equal(doc.estado, 'enviado');
  assert.equal(doc.ambiente, 'certificacion');
  assert.equal(doc.folio, firmado.folio, 'reutiliza su folio');
  assert.equal(doc.caf!.ambiente, 'certificacion');
  assert.ok(e.sii.ambientes.length > 0 && e.sii.ambientes.every((a) => a === 'certificacion'), `fue a ${e.sii.ambientes.join(',')}`);
  // Y no gastó nada del CAF de producción.
  const cafsProd = await prisma.caf.findMany({ where: { empresaId: e.empresa.id, ambiente: 'produccion' } });
  assert.ok(cafsProd.every((c) => c.siguiente === c.desde));
});

test('dos llamadas a la vez: solo una aplica el paso y la auditoría queda una sola vez', async () => {
  e = await crearEscenario();
  await cargarCafsProduccion(e);
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });

  const r = await Promise.allSettled([
    pasarAProduccion(e.deps, e.empresa.id, RESOLUCION),
    pasarAProduccion(e.deps, e.empresa.id, { resolucionNumero: 99, resolucionFecha: '2015-01-01' }),
  ]);
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
  const rechazada = r.find((x) => x.status === 'rejected') as PromiseRejectedResult;
  assert.ok(rechazada.reason instanceof ErrorProduccion);
  assert.match(rechazada.reason.message, /ya est[aá] en producci[oó]n/);
  assert.equal(await prisma.auditoria.count({ where: { accion: 'paso_a_produccion' } }), 1);
  const emp = await empresaDe();
  assert.equal(emp.ambiente, 'produccion');
  assert.ok([80, 99].includes(emp.resolucionNumero));
});

test('una empresa que ya está en producción no se vuelve a pasar; la revisión lo dice', async () => {
  e = await crearEscenario();
  await cargarCafsProduccion(e);
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });
  await pasarAProduccion(e.deps, e.empresa.id, RESOLUCION);
  const r = await revisarProduccion(e.deps, e.empresa.id);
  assert.equal(r.listo, false);
  assert.match(r.faltas.join(' | '), /ya est[aá] en producci[oó]n/);
  await assert.rejects(() => pasarAProduccion(e.deps, e.empresa.id, RESOLUCION), ErrorProduccion);
});

test('la resolución debe ser válida: número positivo y fecha AAAA-MM-DD real y no futura', async () => {
  e = await crearEscenario();
  await cargarCafsProduccion(e);
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });
  for (const mala of [
    { resolucionNumero: 0, resolucionFecha: '2014-08-22' },
    { resolucionNumero: 80, resolucionFecha: '22-08-2014' },
    { resolucionNumero: 80, resolucionFecha: '2014-02-31' },
    { resolucionNumero: 80, resolucionFecha: '2027-01-01' },
    { resolucionNumero: 1.5, resolucionFecha: '2014-08-22' },
  ]) {
    await assert.rejects(() => pasarAProduccion(e.deps, e.empresa.id, mala), ErrorProduccion, JSON.stringify(mala));
  }
  const emp = await empresaDe();
  assert.equal(emp.ambiente, 'certificacion');
  assert.equal(emp.resolucionNumero, 0);
});

test('si entre la revisión y el cambio aparece un documento de certificación pendiente, el cambio se niega', async () => {
  e = await crearEscenario();
  await cargarCafsProduccion(e);
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });
  // El token es lo último que revisa el paso previo: justo ahí «llega» un documento nuevo.
  e.sii.obtenerToken = async () => {
    await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'en_cola' } });
    return 'token-falso';
  };
  await assert.rejects(() => pasarAProduccion(e.deps, e.empresa.id, RESOLUCION), (err: unknown) => err instanceof ErrorProduccion && /certificaci[oó]n/i.test(err.message));
  assert.equal((await empresaDe()).ambiente, 'certificacion');
  assert.equal(await prisma.auditoria.count({ where: { accion: 'paso_a_produccion' } }), 0);
});
