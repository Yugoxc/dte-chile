import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { construirServidor } from '../../src/servidor';
import { crearServicio } from '../../src/auth/servicios';
import { depsDePrueba } from '../ayudas/deps';
import { limpiarBd } from '../ayudas/bd';

const deps = depsDePrueba();
const RUT = '76222222-1';
let token: string;
let tokenAjeno: string;
const app = construirServidor(deps);

before(() => limpiarBd(deps.prisma));
beforeEach(async () => {
  await limpiarBd(deps.prisma);
  deps.encolados.length = 0;
  deps.almacen.objetos.clear();
  await deps.prisma.empresa.create({
    data: {
      rut: RUT, razonSocial: 'Empresa de Prueba SpA', giro: 'x', acteco: [1], direccion: 'x', comuna: 'x', ciudad: 'x',
      correoIntercambio: 'a@b.cl', resolucionNumero: 0, resolucionFecha: new Date('2026-12-01'),
      certificadoCifrado: 'x', certificadoClaveCifrada: 'x', certificadoVenceEl: new Date('2030-01-01'),
    },
  });
  token = (await crearServicio(deps.prisma, { nombre: 'erp', empresas: [RUT] }, deps.llaveMaestra)).token;
  tokenAjeno = (await crearServicio(deps.prisma, { nombre: 'otro-servicio', empresas: ['11111111-1'] }, deps.llaveMaestra)).token;
});
after(async () => {
  await app.close();
  await deps.prisma.$disconnect();
});

const cuerpo33 = () => ({
  tipo: 33,
  fechaEmision: '2026-12-06',
  receptor: { rut: '76.123.456-0', razonSocial: 'Cliente Ñandú SpA', giro: 'Comercio', direccion: 'Calle 1', comuna: 'Ñuñoa', correoContacto: 'pagos@cliente.cl' },
  items: [{ nombre: 'Servicio de desarrollo', cantidad: 1, precioUnitario: 100000 }],
});

const emitir = (cuerpo: unknown, opts: { token?: string | null; clave?: string | null } = {}) => {
  const t = opts.token === undefined ? token : opts.token;
  const k = opts.clave === undefined ? 'clave-1' : opts.clave;
  return app.inject({
    method: 'POST',
    url: `/v1/empresas/${RUT}/documentos`,
    headers: { ...(t ? { authorization: `Bearer ${t}` } : {}), ...(k ? { 'idempotency-key': k } : {}) },
    payload: cuerpo as object,
  });
};

test('sin token 401; token sin permiso sobre el RUT 403', async () => {
  assert.equal((await emitir(cuerpo33(), { token: null })).statusCode, 401);
  assert.equal((await emitir(cuerpo33(), { token: tokenAjeno })).statusCode, 403);
  assert.equal(await deps.prisma.documento.count(), 0);
});

test('sin Idempotency-Key 400', async () => {
  const r = await emitir(cuerpo33(), { clave: null });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /Idempotency-Key/);
});

test('emisión válida: 202 en_cola, un documento, un trabajo y una fila de auditoría', async () => {
  const r = await emitir(cuerpo33());
  assert.equal(r.statusCode, 202);
  assert.equal(r.json().estado, 'en_cola');
  const docs = await deps.prisma.documento.findMany();
  assert.equal(docs.length, 1);
  assert.equal(docs[0].montoTotal, 119000);
  assert.equal(docs[0].receptorRut, '76123456-0');
  assert.deepEqual(deps.encolados, [{ cola: 'emitir', datos: { documentoId: docs[0].id } }]);
  const aud = await deps.prisma.auditoria.findMany();
  assert.equal(aud.length, 1);
  assert.equal(aud[0].accion, 'emision_solicitada');
  assert.equal(aud[0].documentoId, docs[0].id);
});

test('misma clave y mismo cuerpo dos veces: mismo id, un documento y un solo trabajo', async () => {
  const a = await emitir(cuerpo33());
  const b = await emitir(cuerpo33());
  assert.equal(a.json().id, b.json().id);
  assert.equal(await deps.prisma.documento.count(), 1);
  assert.equal(deps.encolados.length, 1);
  assert.equal(await deps.prisma.auditoria.count(), 1);
});

test('dos solicitudes iguales simultáneas dan un solo documento', async () => {
  const [a, b] = await Promise.all([emitir(cuerpo33()), emitir(cuerpo33())]);
  assert.equal(a.statusCode, 202);
  assert.equal(b.statusCode, 202);
  assert.equal(a.json().id, b.json().id);
  assert.equal(await deps.prisma.documento.count(), 1);
});

test('misma clave con otro cuerpo: 409', async () => {
  await emitir(cuerpo33());
  const otro = cuerpo33();
  otro.items[0].precioUnitario = 200000;
  const r = await emitir(otro);
  assert.equal(r.statusCode, 409);
  assert.equal(await deps.prisma.documento.count(), 1);
});

test('33 sin giro del receptor: 422 con campo receptor.giro', async () => {
  const c = cuerpo33();
  delete (c.receptor as { giro?: string }).giro;
  const r = await emitir(c);
  assert.equal(r.statusCode, 422);
  assert.ok(r.json().errores.some((e: { campo: string }) => e.campo === 'receptor.giro'));
  assert.equal(await deps.prisma.documento.count(), 0);
});

test('la 34 no exige giro, dirección ni comuna del receptor', async () => {
  const r = await emitir({
    tipo: 34, fechaEmision: '2026-12-06',
    receptor: { rut: '76123456-0', razonSocial: 'Cliente' },
    items: [{ nombre: 'Servicio exento', cantidad: 1, precioUnitario: 5000, exento: true }],
  });
  assert.equal(r.statusCode, 202);
});

test('RUT del receptor con dígito verificador malo: 422', async () => {
  const c = cuerpo33();
  c.receptor.rut = '76123456-9';
  const r = await emitir(c);
  assert.equal(r.statusCode, 422);
  assert.ok(r.json().errores.some((e: { campo: string }) => e.campo === 'receptor.rut'));
});

test('totalEsperado distinto del calculado: 422 con el total calculado en el mensaje', async () => {
  const r = await emitir({ ...cuerpo33(), totalEsperado: 119001 });
  assert.equal(r.statusCode, 422);
  assert.match(JSON.stringify(r.json()), /119000/);
  const ok = await emitir({ ...cuerpo33(), totalEsperado: 119000 }, { clave: 'otra' });
  assert.equal(ok.statusCode, 202);
});

// Nota de crédito que solo corrige texto (CodRef 2): no lleva montos, total 0. Es la única excepción al «total > 0».
const cuerpo61Texto = (codigo: 1 | 2 | 3 = 2) => ({
  tipo: 61,
  fechaEmision: '2026-12-06',
  receptor: { rut: '76.123.456-0', razonSocial: 'Cliente Ñandú SpA', giro: 'Comercio', direccion: 'Calle 1', comuna: 'Ñuñoa' },
  items: [{ nombre: 'CORRIGE GIRO DEL RECEPTOR', cantidad: 1, precioUnitario: 0 }],
  referencias: [{ tipoDoc: 33, folio: '10', fecha: '2026-12-01', codigo, razon: 'CORRIGE GIRO DEL RECEPTOR' }],
});

test('nota de crédito 61 con CodRef 2 y total 0: se acepta, queda con montoTotal 0 y se encola (totalEsperado 0 también)', async () => {
  const r = await emitir({ ...cuerpo61Texto(2), totalEsperado: 0 });
  assert.equal(r.statusCode, 202, r.body);
  const doc = await deps.prisma.documento.findFirstOrThrow();
  assert.equal(doc.tipo, 61);
  assert.equal(doc.montoTotal, 0);
  assert.deepEqual(deps.encolados, [{ cola: 'emitir', datos: { documentoId: doc.id } }]);
  // totalEsperado distinto de 0 sigue siendo un error de contrato.
  const mal = await emitir({ ...cuerpo61Texto(2), totalEsperado: 1000 }, { clave: 'otra' });
  assert.equal(mal.statusCode, 422);
  assert.ok(mal.json().errores.some((e: { campo: string }) => e.campo === 'totalEsperado'));
});

test('el total 0 sigue rechazado fuera de la corrección de texto: factura 33 y nota 61 con CodRef 1 o 3', async () => {
  const f = cuerpo33();
  f.items[0].precioUnitario = 0;
  const r33 = await emitir(f);
  assert.equal(r33.statusCode, 422);
  assert.match(JSON.stringify(r33.json()), /mayor que cero/);
  for (const codigo of [1, 3] as const) {
    const r = await emitir(cuerpo61Texto(codigo), { clave: `c${codigo}` });
    assert.equal(r.statusCode, 422, `CodRef ${codigo}`);
    assert.match(JSON.stringify(r.json()), /mayor que cero/);
  }
  assert.equal(await deps.prisma.documento.count(), 0);
});

test('glosa con emoji: 422 (nunca se emite con «?»)', async () => {
  const c = cuerpo33();
  c.items[0].nombre = 'Servicio 😀';
  const r = await emitir(c);
  assert.equal(r.statusCode, 422);
  assert.ok(r.json().errores.some((e: { campo: string }) => e.campo === 'items[0].nombre'));
});

test('una nota de crédito sin referencias: 422', async () => {
  const r = await emitir({ ...cuerpo33(), tipo: 61 });
  assert.equal(r.statusCode, 422);
  assert.ok(r.json().errores.some((e: { campo: string }) => e.campo === 'referencias'));
});

test('ítem con cantidad 0: 422 con el campo del ítem', async () => {
  const c = cuerpo33();
  c.items[0].cantidad = 0;
  const r = await emitir(c);
  assert.equal(r.statusCode, 422);
  assert.ok(r.json().errores.some((e: { campo: string }) => e.campo === 'items[0].cantidad'));
});

test('forma del cuerpo inválida: 422 sin tocar la base', async () => {
  const r = await emitir({ tipo: 99 });
  assert.equal(r.statusCode, 422);
  assert.equal(await deps.prisma.documento.count(), 0);
});

test('GET uno, lista con filtros y aislamiento entre servicios', async () => {
  const a = (await emitir(cuerpo33())).json().id as string;
  await emitir({ ...cuerpo33(), fechaEmision: '2026-11-01' }, { clave: 'k2' });

  const uno = await app.inject({ method: 'GET', url: `/v1/empresas/${RUT}/documentos/${a}`, headers: { authorization: `Bearer ${token}` } });
  assert.equal(uno.statusCode, 200);
  assert.deepEqual(uno.json(), { id: a, tipo: 33, ambiente: 'certificacion', folio: null, estado: 'en_cola', detalleEstado: null, montoTotal: 119000, fechaEmision: '2026-12-06', receptorRut: '76123456-0' });

  const lista = await app.inject({ method: 'GET', url: `/v1/empresas/${RUT}/documentos?desde=2026-12-01&hasta=2026-12-31&tipo=33`, headers: { authorization: `Bearer ${token}` } });
  assert.equal(lista.json().documentos.length, 1);
  const todos = await app.inject({ method: 'GET', url: `/v1/empresas/${RUT}/documentos`, headers: { authorization: `Bearer ${token}` } });
  assert.equal(todos.json().documentos.length, 2);

  const ajeno = await app.inject({ method: 'GET', url: `/v1/empresas/${RUT}/documentos/${a}`, headers: { authorization: `Bearer ${tokenAjeno}` } });
  assert.equal(ajeno.statusCode, 403);
  const noExiste = await app.inject({ method: 'GET', url: `/v1/empresas/${RUT}/documentos/inexistente`, headers: { authorization: `Bearer ${token}` } });
  assert.equal(noExiste.statusCode, 404);
});

test('GET xml y pdf desde el almacén; 404 si aún no existen', async () => {
  const id = (await emitir(cuerpo33())).json().id as string;
  const h = { authorization: `Bearer ${token}` };
  assert.equal((await app.inject({ method: 'GET', url: `/v1/empresas/${RUT}/documentos/${id}/xml`, headers: h })).statusCode, 404);
  await deps.almacen.guardar('emitidos/x.xml', Buffer.from('<EnvioDTE>Ñ</EnvioDTE>', 'latin1'));
  await deps.almacen.guardar('emitidos/x.pdf', Buffer.from('%PDF-1.4'));
  await deps.prisma.documento.update({ where: { id }, data: { xmlClave: 'emitidos/x.xml', pdfClave: 'emitidos/x.pdf' } });
  const xml = await app.inject({ method: 'GET', url: `/v1/empresas/${RUT}/documentos/${id}/xml`, headers: h });
  assert.equal(xml.statusCode, 200);
  assert.match(String(xml.headers['content-type']), /application\/xml/);
  assert.deepEqual(xml.rawPayload, Buffer.from('<EnvioDTE>Ñ</EnvioDTE>', 'latin1'));
  const pdf = await app.inject({ method: 'GET', url: `/v1/empresas/${RUT}/documentos/${id}/pdf`, headers: h });
  assert.equal(pdf.headers['content-type'], 'application/pdf');
});

test('la misma Idempotency-Key y el mismo cuerpo en dos empresas son dos documentos distintos', async () => {
  const RUT2 = '11111111-1';
  await deps.prisma.empresa.create({
    data: {
      rut: RUT2, razonSocial: 'Otra SpA', giro: 'x', acteco: [1], direccion: 'x', comuna: 'x', ciudad: 'x',
      correoIntercambio: 'a@b.cl', resolucionNumero: 0, resolucionFecha: new Date('2026-12-01'),
      certificadoCifrado: 'x', certificadoClaveCifrada: 'x', certificadoVenceEl: new Date('2030-01-01'),
    },
  });
  const dual = (await crearServicio(deps.prisma, { nombre: 'erp-dual', empresas: [RUT, RUT2] }, deps.llaveMaestra)).token;
  const enviar = (rut: string) =>
    app.inject({
      method: 'POST',
      url: `/v1/empresas/${rut}/documentos`,
      headers: { authorization: `Bearer ${dual}`, 'idempotency-key': 'misma-clave' },
      payload: cuerpo33(),
    });
  const a = await enviar(RUT);
  const b = await enviar(RUT2);
  assert.equal(a.statusCode, 202);
  assert.equal(b.statusCode, 202, 'no es un 409 ni el documento de la otra empresa');
  assert.notEqual(a.json().id, b.json().id);
  assert.equal(await deps.prisma.documento.count(), 2);
  const docs = await deps.prisma.documento.findMany({ orderBy: { creadoEl: 'asc' }, include: { empresa: true } });
  assert.deepEqual(docs.map((d) => d.empresa.rut), [RUT, RUT2]);
  assert.notEqual(docs[0].huellaSolicitud, docs[1].huellaSolicitud, 'la huella incluye el RUT');
  // Reintentar en cada empresa devuelve el documento de ESA empresa.
  assert.equal((await enviar(RUT)).json().id, a.json().id);
  assert.equal((await enviar(RUT2)).json().id, b.json().id);
  assert.equal(await deps.prisma.documento.count(), 2);
});

test('montos que desbordan la columna (> 2.147.483.647) o cifras absurdas: 422, sin documento y sin 500', async () => {
  for (const precio of [3_000_000_000, 1e20, 1e308]) {
    const c = cuerpo33();
    c.items[0].precioUnitario = precio;
    const r = await emitir(c, { clave: `k-${precio}` });
    assert.equal(r.statusCode, 422, String(precio));
    assert.ok(r.json().errores.length > 0);
  }
  assert.equal(await deps.prisma.documento.count(), 0);
});

// ── Validación previa (antes de reservar folio): 422 ──
test('una factura 33 con solo ítems exentos: 422 (corresponde la 34)', async () => {
  const c = cuerpo33();
  (c.items[0] as { exento?: boolean }).exento = true;
  const r = await emitir(c);
  assert.equal(r.statusCode, 422);
  assert.ok(r.json().errores.some((e: { campo: string; mensaje: string }) => e.campo === 'items' && /afecto/.test(e.mensaje)));
  assert.equal(await deps.prisma.documento.count(), 0);
  // Con al menos uno afecto sigue siendo válida.
  const ok = cuerpo33();
  ok.items.push({ nombre: 'Exento', cantidad: 1, precioUnitario: 1000, exento: true } as never);
  assert.equal((await emitir(ok, { clave: 'mixta' })).statusCode, 202);
});

test('fechaEmision futura o de más de 60 días atrás: 422 (por la fecha de Chile, no la de UTC)', async () => {
  const original = deps.reloj;
  try {
    deps.reloj = () => new Date('2026-12-07T01:00:00Z'); // en Chile todavía es 2026-12-06 (22:00)
    const hoy = cuerpo33(); // fechaEmision 2026-12-06
    assert.equal((await emitir(hoy, { clave: 'hoy' })).statusCode, 202, 'es hoy en Chile');
    const manana = { ...cuerpo33(), fechaEmision: '2026-12-07' };
    const r = await emitir(manana, { clave: 'manana' });
    assert.equal(r.statusCode, 422);
    assert.ok(r.json().errores.some((e: { campo: string }) => e.campo === 'fechaEmision'));

    deps.reloj = () => new Date('2026-12-06T12:00:00Z');
    assert.equal((await emitir({ ...cuerpo33(), fechaEmision: '2026-10-07' }, { clave: 'justo-60' })).statusCode, 202, '60 días exactos se admiten');
    const vieja = await emitir({ ...cuerpo33(), fechaEmision: '2026-10-06' }, { clave: 'vieja' });
    assert.equal(vieja.statusCode, 422);
    assert.match(JSON.stringify(vieja.json()), /60 días/);
  } finally {
    deps.reloj = original;
  }
});

test('un reintento de una emisión ya aceptada devuelve su documento aunque hoy la fecha ya no pase la validación', async () => {
  const original = deps.reloj;
  try {
    const a = await emitir(cuerpo33(), { clave: 'reintento' });
    assert.equal(a.statusCode, 202);
    deps.reloj = () => new Date('2027-03-01T12:00:00Z'); // 85 días después
    const b = await emitir(cuerpo33(), { clave: 'reintento' });
    assert.equal(b.statusCode, 202);
    assert.equal(b.json().id, a.json().id);
    // Con otro cuerpo sigue siendo un conflicto, no un 422 de fecha.
    const otro = cuerpo33();
    otro.items[0].precioUnitario = 1;
    assert.equal((await emitir(otro, { clave: 'reintento' })).statusCode, 409);
  } finally {
    deps.reloj = original;
  }
});

// ── Paginación del listado ──
async function sembrar(n: number) {
  const empresa = await deps.prisma.empresa.findUniqueOrThrow({ where: { rut: RUT } });
  const servicio = await deps.prisma.servicio.findFirstOrThrow({ where: { nombre: 'erp' } });
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const d = await deps.prisma.documento.create({
      data: {
        empresaId: empresa.id, servicioId: servicio.id, claveIdempotencia: `p-${i}`, huellaSolicitud: 'h', tipo: 33, ambiente: 'certificacion',
        receptorRut: '76123456-0', fechaEmision: new Date(`2026-12-0${1 + (i % 3)}T00:00:00Z`), montoTotal: 1000 + i, solicitud: {},
      },
    });
    ids.push(d.id);
  }
  return ids;
}
const listar = (q: string, t = token) => app.inject({ method: 'GET', url: `/v1/empresas/${RUT}/documentos${q}`, headers: { authorization: `Bearer ${t}` } });

test('listado paginado: orden descendente, límite y cursor recorren todo sin repetir ni saltarse nada', async () => {
  await sembrar(7);
  const vistos: string[] = [];
  let cursor: string | null = null;
  let paginas = 0;
  do {
    const r = await listar(`?limite=3${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(r.statusCode, 200);
    const cuerpo = r.json() as { documentos: { id: string; fechaEmision: string }[]; siguienteCursor: string | null };
    assert.ok(cuerpo.documentos.length <= 3);
    vistos.push(...cuerpo.documentos.map((d) => d.id));
    cursor = cuerpo.siguienteCursor;
    paginas++;
  } while (cursor && paginas < 10);
  assert.equal(paginas, 3);
  assert.equal(new Set(vistos).size, 7);
  const todos = (await listar('?limite=500')).json() as { documentos: { id: string; fechaEmision: string }[]; siguienteCursor: string | null };
  assert.deepEqual(vistos, todos.documentos.map((d) => d.id), 'mismo orden que sin paginar');
  assert.equal(todos.siguienteCursor, null);
  const fechas = todos.documentos.map((d) => d.fechaEmision);
  assert.deepEqual(fechas, [...fechas].sort().reverse(), 'fecha de emisión descendente');
});

test('limite: por defecto 100, máximo 500; fuera de rango o cursor ajeno: 400', async () => {
  await sembrar(2);
  assert.equal((await listar('?limite=501')).statusCode, 400);
  assert.equal((await listar('?limite=0')).statusCode, 400);
  assert.equal((await listar('?limite=abc')).statusCode, 400);
  assert.equal((await listar('?cursor=no-existe')).statusCode, 400);
  const r = await listar('');
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().documentos.length, 2);
  assert.equal(r.json().siguienteCursor, null);
});

// ── Ambiente del documento ──
test('el documento nace con el ambiente actual de la empresa y la consulta lo devuelve', async () => {
  const a = await emitir(cuerpo33(), { clave: 'cert' });
  assert.equal((await deps.prisma.documento.findUniqueOrThrow({ where: { id: a.json().id } })).ambiente, 'certificacion');
  await deps.prisma.empresa.update({ where: { rut: RUT }, data: { ambiente: 'produccion' } });
  const b = await emitir(cuerpo33(), { clave: 'prod' });
  assert.equal((await deps.prisma.documento.findUniqueOrThrow({ where: { id: b.json().id } })).ambiente, 'produccion');
  const uno = await app.inject({ method: 'GET', url: `/v1/empresas/${RUT}/documentos/${b.json().id}`, headers: { authorization: `Bearer ${token}` } });
  assert.equal(uno.json().ambiente, 'produccion');
});

test('el listado devuelve ambiente y filtra por el ambiente actual de la empresa salvo ?ambiente=', async () => {
  await emitir(cuerpo33(), { clave: 'cert' });
  await deps.prisma.empresa.update({ where: { rut: RUT }, data: { ambiente: 'produccion' } });
  await emitir(cuerpo33(), { clave: 'prod' });
  type Lista = { documentos: { ambiente: string }[] };
  const actual = (await listar('')).json() as Lista;
  assert.deepEqual(actual.documentos.map((d) => d.ambiente), ['produccion']);
  const cert = (await listar('?ambiente=certificacion')).json() as Lista;
  assert.deepEqual(cert.documentos.map((d) => d.ambiente), ['certificacion']);
  const prod = (await listar('?ambiente=produccion')).json() as Lista;
  assert.deepEqual(prod.documentos.map((d) => d.ambiente), ['produccion']);
  assert.equal((await listar('?ambiente=pruebas')).statusCode, 400);
});
