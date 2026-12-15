import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cargarCaf, foliosDisponibles, reservarFolio, ErrorFolios, abrirCaf } from '../../src/emision/folios';
import { ErrorCaf } from '../../src/sii/caf';
import { crearCafDePrueba } from '../ayudas/caf-de-prueba';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { descifrarTexto } from '../../src/seguridad/cifrado';

const prisma = prismaDePrueba();
const llave = randomBytes(32);
const RUT = '76222222-1';
let empresa: { id: string; rut: string };
const alertas: string[] = [];
const opts = { alertar: async (a: string) => void alertas.push(a), umbral: 20 };

async function crearEmpresa() {
  return prisma.empresa.create({
    data: {
      rut: RUT, razonSocial: 'Empresa de Prueba SpA', giro: 'x', acteco: [1], direccion: 'x', comuna: 'x', ciudad: 'x',
      correoIntercambio: 'a@b.cl', resolucionNumero: 0, resolucionFecha: new Date('2026-12-01'),
      certificadoCifrado: 'x', certificadoClaveCifrada: 'x', certificadoVenceEl: new Date('2030-01-01'),
    },
  });
}

before(() => limpiarBd(prisma));
beforeEach(async () => {
  await limpiarBd(prisma);
  alertas.length = 0;
  empresa = await crearEmpresa();
});
after(() => prisma.$disconnect());

test('el CAF se guarda cifrado y se puede abrir', async () => {
  const xml = crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 30 });
  const { caf, disponibles } = await cargarCaf(prisma, empresa, xml, llave, 'certificacion', opts);
  assert.equal(disponibles, 30);
  assert.ok(!caf.xmlCifrado.includes('RSASK'));
  assert.match(descifrarTexto(caf.llavePrivadaCifrada, llave), /PRIVATE KEY/);
  assert.equal(abrirCaf(caf, llave).hasta, 30);
});

test('rechaza CAF de otro RUT, de un tipo no permitido y rangos que se pisan', async () => {
  await assert.rejects(cargarCaf(prisma, empresa, crearCafDePrueba({ rut: '11111111-1', tipo: 33, desde: 1, hasta: 5 }), llave, 'certificacion'), /RUT/);
  await assert.rejects(cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 39, desde: 1, hasta: 5 }), llave, 'certificacion'), /no permitido/);
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 30 }), llave, 'certificacion', opts);
  await assert.rejects(
    cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 20, hasta: 60 }), llave, 'certificacion', opts),
    (e: unknown) => e instanceof ErrorCaf && /se pisa/.test(e.message),
  );
  // el mismo rango en otro tipo sí es válido
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 34, desde: 1, hasta: 30 }), llave, 'certificacion', opts);
});

test('20 reservas simultáneas dan 20 folios distintos y consecutivos', async () => {
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 100, hasta: 199 }), llave, 'certificacion', opts);
  const r = await Promise.all(Array.from({ length: 20 }, () => reservarFolio(prisma, empresa.id, 33, undefined, opts)));
  const folios = r.map((x) => x.folio).sort((a, b) => a - b);
  assert.deepEqual(folios, Array.from({ length: 20 }, (_, i) => 100 + i));
  assert.equal(await foliosDisponibles(prisma, empresa.id, 33, 'certificacion'), 80);
});

test('al agotar el rango lanza ErrorFolios y no toca nada', async () => {
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 2 }), llave, 'certificacion', opts);
  await reservarFolio(prisma, empresa.id, 33, undefined, opts);
  await reservarFolio(prisma, empresa.id, 33, undefined, opts);
  alertas.length = 0;
  await assert.rejects(reservarFolio(prisma, empresa.id, 33, undefined, opts), (e: unknown) => e instanceof ErrorFolios && e.message === 'sin folios');
  const caf = await prisma.caf.findFirstOrThrow();
  assert.equal(caf.siguiente, 3);
  assert.deepEqual(alertas, ['Sin folios']);
});

test('al agotarse un CAF usa el siguiente, en orden', async () => {
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 2, fecha: '2026-11-01' }), llave, 'certificacion', opts);
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 500, hasta: 501, fecha: '2026-12-01' }), llave, 'certificacion', opts);
  const folios: number[] = [];
  for (let i = 0; i < 4; i++) folios.push((await reservarFolio(prisma, empresa.id, 33, undefined, opts)).folio);
  assert.deepEqual(folios, [1, 2, 500, 501]);
});

test('alerta una sola vez al bajar de UMBRAL_FOLIOS', async () => {
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 30 }), llave, 'certificacion', opts);
  assert.deepEqual(alertas, []); // 30 ≥ 20
  for (let i = 0; i < 15; i++) await reservarFolio(prisma, empresa.id, 33, undefined, opts);
  assert.deepEqual(alertas, ['Quedan pocos folios']); // cruzó 20 → una vez, no 5
});

test('con documentoId el folio queda asignado al documento en la misma transacción', async () => {
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 30 }), llave, 'certificacion', opts);
  const servicio = await prisma.servicio.create({ data: { nombre: 's', tokenHash: 'h', empresas: [RUT] } });
  const doc = await prisma.documento.create({
    data: {
      empresaId: empresa.id, servicioId: servicio.id, claveIdempotencia: 'k', huellaSolicitud: 'h', tipo: 33, ambiente: 'certificacion',
      receptorRut: '11111111-1', fechaEmision: new Date('2026-12-06'), montoTotal: 1, solicitud: {},
    },
  });
  const r = await reservarFolio(prisma, empresa.id, 33, doc.id, opts);
  const d = await prisma.documento.findUniqueOrThrow({ where: { id: doc.id } });
  assert.equal(d.folio, r.folio);
  assert.equal(d.cafId, r.cafId);
});

test('dos reservas simultáneas para el MISMO documento consumen un solo folio (el segundo no se quema)', async () => {
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 30 }), llave, 'certificacion', opts);
  const servicio = await prisma.servicio.create({ data: { nombre: 's', tokenHash: 'h', empresas: [RUT] } });
  const doc = await prisma.documento.create({
    data: {
      empresaId: empresa.id, servicioId: servicio.id, claveIdempotencia: 'k', huellaSolicitud: 'h', tipo: 33, ambiente: 'certificacion',
      receptorRut: '11111111-1', fechaEmision: new Date('2026-12-06'), montoTotal: 1, solicitud: {},
    },
  });
  alertas.length = 0;
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => reservarFolio(prisma, empresa.id, 33, doc.id, opts)));
  assert.equal(a.folio, b.folio);
  assert.equal(a.folio, c.folio);
  assert.equal(a.cafId, b.cafId);
  const caf = await prisma.caf.findFirstOrThrow();
  assert.equal(caf.siguiente, 2, 'solo se consumió un folio');
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: doc.id } })).folio, a.folio);
  // Una reserva posterior (documento que ya tiene folio) devuelve el mismo.
  assert.equal((await reservarFolio(prisma, empresa.id, 33, doc.id, opts)).folio, a.folio);
  assert.equal((await prisma.caf.findFirstOrThrow()).siguiente, 2);
  assert.deepEqual(alertas, []);
});

test('un CAF solo sirve en su ambiente: el de otro ambiente no se usa y el error lo dice', async () => {
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 30 }), llave, 'produccion', opts);
  assert.equal(await foliosDisponibles(prisma, empresa.id, 33, 'produccion'), 30);
  assert.equal(await foliosDisponibles(prisma, empresa.id, 33, 'certificacion'), 0);
  // Sin documento ni opción, el ambiente es el de la empresa (certificación por defecto): el CAF de producción no se toca.
  await assert.rejects(
    reservarFolio(prisma, empresa.id, 33, undefined, opts),
    (e: unknown) => e instanceof ErrorFolios && /certificacion/.test(e.message) && /otro ambiente/.test(e.message),
  );
  assert.equal((await prisma.caf.findFirstOrThrow()).siguiente, 1);
  // Al pasar la empresa a producción, ese CAF sí sirve.
  await prisma.empresa.update({ where: { id: empresa.id }, data: { ambiente: 'produccion' } });
  assert.equal((await reservarFolio(prisma, empresa.id, 33, undefined, opts)).folio, 1);
});

test('con documentoId el folio sale del CAF del ambiente DEL DOCUMENTO, aunque la empresa ya esté en otro', async () => {
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 30 }), llave, 'certificacion', opts);
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 30 }), llave, 'produccion', opts);
  const servicio = await prisma.servicio.create({ data: { nombre: 's', tokenHash: 'h', empresas: [RUT] } });
  const nuevo = (clave: string, ambiente: string) =>
    prisma.documento.create({
      data: { empresaId: empresa.id, servicioId: servicio.id, claveIdempotencia: clave, huellaSolicitud: 'h', tipo: 33, ambiente, receptorRut: '11111111-1', fechaEmision: new Date('2026-12-06'), montoTotal: 1, solicitud: {} },
    });
  const docCert = await nuevo('c', 'certificacion');
  await prisma.empresa.update({ where: { id: empresa.id }, data: { ambiente: 'produccion' } });
  const r = await reservarFolio(prisma, empresa.id, 33, docCert.id, opts);
  const caf = await prisma.caf.findUniqueOrThrow({ where: { id: r.cafId } });
  assert.equal(caf.ambiente, 'certificacion');
  assert.equal((await prisma.caf.findFirstOrThrow({ where: { ambiente: 'produccion' } })).siguiente, 1, 'el CAF de producción no se tocó');
});

test('con la empresa en producción nunca se reserva de un CAF de certificación (aunque sea el único): ErrorFolios y alerta', async () => {
  await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 30 }), llave, 'certificacion', opts);
  await prisma.empresa.update({ where: { id: empresa.id }, data: { ambiente: 'produccion' } });
  alertas.length = 0;
  await assert.rejects(
    reservarFolio(prisma, empresa.id, 33, undefined, opts),
    (e: unknown) => e instanceof ErrorFolios && /produccion/.test(e.message) && /otro ambiente/.test(e.message),
  );
  assert.deepEqual(alertas, ['Sin folios']);
  assert.equal((await prisma.caf.findFirstOrThrow()).siguiente, 1);
});

test('el mismo rango 1-50 se acepta en certificación y en producción (coexisten)', async () => {
  const xml = crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 50 });
  const a = await cargarCaf(prisma, empresa, xml, llave, 'certificacion', opts);
  const b = await cargarCaf(prisma, empresa, xml, llave, 'produccion', opts);
  assert.equal(a.caf.ambiente, 'certificacion');
  assert.equal(b.caf.ambiente, 'produccion');
  assert.equal(await prisma.caf.count(), 2);
  assert.equal(await foliosDisponibles(prisma, empresa.id, 33, 'certificacion'), 50);
  assert.equal(await foliosDisponibles(prisma, empresa.id, 33, 'produccion'), 50);
  // Cada ambiente reserva de lo suyo, empezando ambos en el folio 1.
  assert.equal((await reservarFolio(prisma, empresa.id, 33, undefined, { ...opts, ambiente: 'certificacion' })).folio, 1);
  assert.equal((await reservarFolio(prisma, empresa.id, 33, undefined, { ...opts, ambiente: 'produccion' })).folio, 1);
});

test('dos CAF del MISMO ambiente con rangos que se pisan (1-50 y 40-90) se rechazan en ambos ambientes', async () => {
  for (const ambiente of ['certificacion', 'produccion'] as const) {
    await cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 50 }), llave, ambiente, opts);
    await assert.rejects(
      cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 40, hasta: 90 }), llave, ambiente, opts),
      (e: unknown) => e instanceof ErrorCaf && /se pisa/.test(e.message),
    );
  }
  assert.equal(await prisma.caf.count(), 2);
});

test('un documento folio 1 de certificación y otro folio 1 de producción conviven; repetir folio en el mismo ambiente no', async () => {
  const servicio = await prisma.servicio.create({ data: { nombre: 's', tokenHash: 'h', empresas: [RUT] } });
  const nuevo = (clave: string, ambiente: string) =>
    prisma.documento.create({
      data: { empresaId: empresa.id, servicioId: servicio.id, claveIdempotencia: clave, huellaSolicitud: 'h', tipo: 33, ambiente, folio: 1, receptorRut: '11111111-1', fechaEmision: new Date('2026-12-06'), montoTotal: 1, solicitud: {} },
    });
  await nuevo('a', 'certificacion');
  await nuevo('b', 'produccion');
  assert.equal(await prisma.documento.count({ where: { folio: 1 } }), 2);
  await assert.rejects(nuevo('c', 'produccion'), /Unique constraint/);
});

test('cargar un CAF exige un ambiente válido', async () => {
  await assert.rejects(cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 5 }), llave, 'otro' as 'produccion'), /ambiente/);
  await assert.rejects(cargarCaf(prisma, empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 5 }), llave, undefined as unknown as 'produccion'), /ambiente/);
  assert.equal(await prisma.caf.count(), 0);
});
