import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { construirServidor } from '../../src/servidor';
import { ErrorSii } from '../../src/sii/errores';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { caido, crearEscenario, tokenVencidoReclamos, RUT, type EscenarioWorker } from '../ayudas/escenario';
import { crearRecibido } from '../ayudas/recibido';

const prisma = prismaDePrueba();
let e: EscenarioWorker;
let app: FastifyInstance;
let tokenAjeno: string;
const dia = 86_400_000;
const AHORA = new Date('2026-12-06T12:00:00Z');

beforeEach(async () => {
  await limpiarBd(prisma);
  await e?.deps.prisma.$disconnect();
  await app?.close();
  e = await crearEscenario();
  app = construirServidor(e.deps);
  const { crearServicio } = await import('../../src/auth/servicios');
  tokenAjeno = (await crearServicio(prisma, { nombre: 'otro-servicio', empresas: ['11111111-1'] }, e.deps.llaveMaestra)).token;
});
after(async () => {
  await app?.close();
  await e?.deps.prisma.$disconnect();
  await prisma.$disconnect();
});

const aut = (t = e.token) => ({ authorization: `Bearer ${t}` });
const get = (url: string, t: string | null = e.token) => app.inject({ method: 'GET', url, headers: t ? aut(t) : {} });
const accionar = (id: string, cuerpo: unknown, t: string | null = e.token) =>
  app.inject({ method: 'POST', url: `/v1/empresas/${RUT}/recibidos/${id}/accion`, headers: t ? aut(t) : {}, payload: cuerpo as object });
const recibido = (id: string) => prisma.recibido.findUniqueOrThrow({ where: { id } });

test('sin token 401; token sin permiso sobre el RUT 403, en todas las rutas', async () => {
  const r = await crearRecibido(e);
  for (const [metodo, url] of [
    ['GET', `/v1/empresas/${RUT}/recibidos`],
    ['GET', `/v1/empresas/${RUT}/recibidos/${r.id}`],
    ['GET', `/v1/empresas/${RUT}/recibidos/${r.id}/xml`],
    ['POST', `/v1/empresas/${RUT}/recibidos/${r.id}/accion`],
  ] as const) {
    assert.equal((await app.inject({ method: metodo, url, payload: metodo === 'POST' ? { accion: 'ACD' } : undefined })).statusCode, 401, `${metodo} ${url} sin token`);
    assert.equal((await app.inject({ method: metodo, url, headers: aut(tokenAjeno), payload: metodo === 'POST' ? { accion: 'ACD' } : undefined })).statusCode, 403, `${metodo} ${url} ajeno`);
  }
  assert.equal(e.sii.acciones.length, 0);
});

test('lista paginada, más nuevos primero, filtrada por estado y fechas; montos como número y señales de legitimidad', async () => {
  const a = await crearRecibido(e, { fechaEmision: new Date('2026-12-01'), montoNeto: null, montoExento: null, montoIva: null, montoTotal: 5_000_000_000n });
  const b = await crearRecibido(e, { fechaEmision: new Date('2026-12-03'), estado: 'aceptado', accionSii: 'ACD', firmaOk: false, fechaRecepcionSii: new Date('2026-12-03T15:00:00Z'), alertas: { conflicto: [{ correoId: 'x', xmlClave: 'k', el: '2026-12-04T00:00:00Z' }] } });
  const c = await crearRecibido(e, { fechaEmision: new Date('2026-12-02') });
  const d = await crearRecibido(e, { fechaEmision: new Date('2026-12-04'), ambiente: 'produccion' }); // sin ?ambiente= salen los dos

  const p1 = (await get(`/v1/empresas/${RUT}/recibidos?limite=2`)).json();
  assert.deepEqual(p1.recibidos.map((x: { id: string }) => x.id), [d.id, b.id]);
  assert.equal(p1.siguienteCursor, b.id);
  const p2 = (await get(`/v1/empresas/${RUT}/recibidos?limite=2&cursor=${p1.siguienteCursor}`)).json();
  assert.deepEqual(p2.recibidos.map((x: { id: string }) => x.id), [c.id, a.id]);
  assert.equal(p2.siguienteCursor, null);

  assert.equal(p2.recibidos[1].montoTotal, 5_000_000_000);
  assert.equal(p2.recibidos[1].montoNeto, null);
  assert.equal(p2.recibidos[1].confirmadoSii, false);
  assert.equal(p2.recibidos[1].conflicto, false);
  assert.equal(p2.recibidos[1].plazoVenceEl, null);
  assert.deepEqual([p1.recibidos[1].firmaOk, p1.recibidos[1].tedOk, p1.recibidos[1].confirmadoSii, p1.recibidos[1].conflicto, p1.recibidos[1].accionSii], [false, true, true, true, 'ACD']);
  assert.equal(p1.recibidos[1].fechaEmision, '2026-12-03');

  const aceptados = (await get(`/v1/empresas/${RUT}/recibidos?estado=aceptado`)).json();
  assert.deepEqual(aceptados.recibidos.map((x: { id: string }) => x.id), [b.id]);
  const rango = (await get(`/v1/empresas/${RUT}/recibidos?desde=2026-12-02&hasta=2026-12-02`)).json();
  assert.deepEqual(rango.recibidos.map((x: { id: string }) => x.id), [c.id]);
  const prod = (await get(`/v1/empresas/${RUT}/recibidos?ambiente=produccion`)).json();
  assert.equal(prod.recibidos.length, 1);
  assert.equal((await get(`/v1/empresas/${RUT}/recibidos?estado=inventado`)).statusCode, 400);
  assert.equal((await get(`/v1/empresas/${RUT}/recibidos?cursor=no-existe`)).statusCode, 400);
});

test('detalle: trae los conflictos y las fechas; 404 si no existe; el xml sale en ISO-8859-1', async () => {
  const conflicto = { correoId: 'c9', xmlClave: 'recibidos/x.conflicto-1.xml', el: '2026-12-04T00:00:00.000Z' };
  const r = await crearRecibido(e, { alertas: { conflicto: [conflicto] }, fechaRecepcionSii: new Date('2026-12-02T10:00:00Z'), plazoVenceEl: new Date('2026-12-10T10:00:00Z') });
  const d = (await get(`/v1/empresas/${RUT}/recibidos/${r.id}`)).json();
  assert.equal(d.id, r.id);
  assert.deepEqual(d.conflictos, [conflicto]);
  assert.equal(d.conflicto, true);
  assert.equal(d.fechaRecepcionSii, '2026-12-02T10:00:00.000Z');
  assert.equal(d.plazoVenceEl, '2026-12-10T10:00:00.000Z');
  assert.equal((await get(`/v1/empresas/${RUT}/recibidos/no-existe`)).statusCode, 404);

  assert.equal((await get(`/v1/empresas/${RUT}/recibidos/${r.id}/xml`)).statusCode, 404); // aún no está en el almacén
  await e.deps.almacen.guardar(r.xmlClave, Buffer.from('<EnvioDTE/>'), 'application/xml');
  const x = await get(`/v1/empresas/${RUT}/recibidos/${r.id}/xml`);
  assert.equal(x.statusCode, 200);
  assert.match(String(x.headers['content-type']), /application\/xml; charset=ISO-8859-1/);
  assert.equal(x.body, '<EnvioDTE/>');
});

test('ACD: llama al SII con el documento y su ambiente, queda aceptado y deja auditoría con la glosa', async () => {
  const r = await crearRecibido(e);
  const res = await accionar(r.id, { accion: 'ACD', glosa: 'conforme con la orden de compra' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().estado, 'aceptado');
  assert.deepEqual(e.sii.acciones, [{ doc: { emisorRut: r.emisorRut, tipo: r.tipo, folio: r.folio }, accion: 'ACD' }]);
  assert.deepEqual(e.sii.ambientes, ['certificacion', 'certificacion']); // token + acción
  const g = await recibido(r.id);
  assert.deepEqual([g.estado, g.accionSii], ['aceptado', 'ACD']);
  assert.equal(g.accionEl?.toISOString(), AHORA.toISOString());
  const aud = await prisma.auditoria.findMany({ where: { accion: 'recibido_accion' } });
  assert.equal(aud.length, 1);
  assert.equal(aud[0].servicioId, e.servicio.id);
  assert.equal(aud[0].empresaRut, RUT);
  assert.equal((aud[0].datos as { recibidoId: string; glosa: string }).recibidoId, r.id);
  assert.equal((aud[0].datos as { glosa: string }).glosa, 'conforme con la orden de compra');
});

test('cada acción lleva a su estado: ERM aceptado; RCD, RFP y RFT reclamado', async () => {
  for (const [accion, estado] of [['ERM', 'aceptado'], ['RCD', 'reclamado'], ['RFP', 'reclamado'], ['RFT', 'reclamado']] as const) {
    const r = await crearRecibido(e);
    const res = await accionar(r.id, { accion });
    assert.equal(res.statusCode, 200, accion);
    assert.equal((await recibido(r.id)).estado, estado, accion);
  }
});

test('cuerpo inválido: 400 sin llamar al SII', async () => {
  const r = await crearRecibido(e);
  assert.equal((await accionar(r.id, { accion: 'XXX' })).statusCode, 400);
  assert.equal((await accionar(r.id, {})).statusCode, 400);
  assert.equal((await accionar(r.id, { accion: 'ACD', glosa: 'x'.repeat(501) })).statusCode, 400);
  assert.equal((await accionar('no-existe', { accion: 'ACD' })).statusCode, 404);
  assert.equal(e.sii.acciones.length, 0);
});

test('una segunda acción es 409 con lo ya registrado y sin llamar al SII', async () => {
  const r = await crearRecibido(e);
  assert.equal((await accionar(r.id, { accion: 'ACD' })).statusCode, 200);
  e.sii.acciones.length = 0;
  const otra = await accionar(r.id, { accion: 'RCD' });
  assert.equal(otra.statusCode, 409);
  assert.equal(otra.json().estado, 'aceptado');
  assert.equal(otra.json().accionSii, 'ACD');
  assert.equal(e.sii.acciones.length, 0);
  assert.equal((await recibido(r.id)).accionSii, 'ACD');
});

// El plazo exacto (+8×24 h) es informativo: el corte local es el fin del 8.º día calendario en Chile, porque la ley
// dice «ocho días corridos» y si el SII cuenta por día un 422 local rechazaría un reclamo todavía válido, sin vuelta atrás.
test('corte local: hasta la medianoche de Chile del 8.º día el SII decide; desde ahí 422 sin llamarlo', async () => {
  // Recibido por el SII el 1-dic 12:00 (Chile, UTC-3): el plazo exacto cae el 9-dic 12:00; el corte, el 10-dic 00:00 (03:00Z).
  const plazo = new Date('2026-12-09T15:00:00Z');
  const casos: [string, number][] = [
    ['2026-12-09T15:00:01Z', 200], // pasó el plazo exacto: el SII todavía decide
    ['2026-12-10T02:59:59Z', 200], // un segundo antes de la medianoche de Chile
    ['2026-12-10T03:00:00Z', 422], // medianoche de Chile
  ];
  for (const [ahora, esperado] of casos) {
    const r = await crearRecibido(e, { plazoVenceEl: plazo });
    e.deps.reloj = () => new Date(ahora);
    e.sii.acciones.length = 0;
    const res = await accionar(r.id, { accion: 'ACD' });
    assert.equal(res.statusCode, esperado, ahora);
    if (esperado === 422) {
      assert.equal(res.json().codigo, 'FUERA_DE_PLAZO');
      assert.equal(e.sii.acciones.length, 0);
      assert.equal((await recibido(r.id)).estado, 'recibido');
    } else {
      assert.equal(e.sii.acciones.length, 1);
    }
  }
});

test('plazo null no bloquea; con plazo vigente el SII decide', async () => {
  const sinFecha = await crearRecibido(e, { plazoVenceEl: null });
  assert.equal((await accionar(sinFecha.id, { accion: 'ACD' })).statusCode, 200);
  const vigente = await crearRecibido(e, { plazoVenceEl: new Date(AHORA.getTime() + dia) });
  assert.equal((await accionar(vigente.id, { accion: 'ACD' })).statusCode, 200);
});

test('un recibido en aceptado_tacito (inferencia local) no bloquea: se llama al SII y la acción real pisa al tácito', async () => {
  const r = await crearRecibido(e, { estado: 'aceptado_tacito', plazoVenceEl: new Date(AHORA.getTime() + dia) });
  const res = await accionar(r.id, { accion: 'RCD' });
  assert.equal(res.statusCode, 200);
  assert.equal(e.sii.acciones.length, 1);
  const g = await recibido(r.id);
  assert.deepEqual([g.estado, g.accionSii], ['reclamado', 'RCD']);
});

test('el SII dice «ya tiene acción»: se confirma en el historial, se guarda la acción real (la última) y se responde 409', async () => {
  const r = await crearRecibido(e);
  e.sii.guionAccion.push(new ErrorSii('el documento ya tiene una acción registrada (código 7)', 'YA_TIENE_ACCION', false, true));
  e.sii.eventos = [
    { accion: 'RCD', fecha: new Date('2026-12-05T10:00:00Z') },
    { accion: 'CED', fecha: new Date('2026-12-05T11:00:00Z') }, // no es acción del receptor
  ];
  const res = await accionar(r.id, { accion: 'ACD' });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().estado, 'reclamado');
  assert.equal(res.json().accionSii, 'RCD');
  const g = await recibido(r.id);
  assert.deepEqual([g.estado, g.accionSii], ['reclamado', 'RCD']);
  assert.equal(g.accionEl?.toISOString(), '2026-12-05T10:00:00.000Z');
  assert.equal((await prisma.auditoria.count({ where: { accion: 'recibido_accion_ya_registrada' } })), 1);
});

test('«ya tiene acción» sin evento en el historial: 502 provisional, el estado no cambia y se alerta una sola vez', async () => {
  const r = await crearRecibido(e);
  for (let i = 0; i < 2; i++) {
    e.sii.guionAccion.push(new ErrorSii('el documento ya tiene una acción registrada (código 7)', 'YA_TIENE_ACCION', false, true));
    e.sii.eventos = i === 0 ? [] : [{ accion: 'CED', fecha: new Date('2026-12-05T11:00:00Z') }];
    const res = await accionar(r.id, { accion: 'ACD' });
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().codigo, 'YA_TIENE_ACCION');
    assert.equal(res.json().provisional, true);
  }
  const g = await recibido(r.id);
  assert.deepEqual([g.estado, g.accionSii], ['recibido', null]);
  assert.equal(e.deps.alertas.length, 1);
  assert.equal(await prisma.auditoria.count({ where: { accion: 'recibido_accion_sin_resolver' } }), 2);
});

test('FUERA_DE_PLAZO y NO_EXISTE del SII: 422 provisional, el estado no cambia, auditoría y una alerta', async () => {
  const r = await crearRecibido(e);
  for (const codigo of ['FUERA_DE_PLAZO', 'NO_EXISTE']) {
    e.sii.guionAccion.push(new ErrorSii(`del SII: ${codigo}`, codigo, false, true));
    const res = await accionar(r.id, { accion: 'RCD' });
    assert.equal(res.statusCode, 422, codigo);
    assert.equal(res.json().codigo, codigo);
    assert.equal(res.json().provisional, true);
  }
  e.sii.guionAccion.push(new ErrorSii('del SII: FUERA_DE_PLAZO', 'FUERA_DE_PLAZO', false, true));
  await accionar(r.id, { accion: 'RCD' });
  const g = await recibido(r.id);
  assert.deepEqual([g.estado, g.accionSii], ['recibido', null]);
  assert.equal(e.deps.alertas.length, 2); // una por código; la repetición de FUERA_DE_PLAZO no vuelve a avisar
  const aud = await prisma.auditoria.findMany({ where: { accion: 'recibido_accion_sin_resolver' } });
  assert.equal(aud.length, 3);
  assert.equal((aud[0].datos as { provisional: boolean }).provisional, true);
});

test('un código desconocido del SII (REGISTRO_<n>, reintentable pero provisional) es 502 con el código y no 503', async () => {
  const r = await crearRecibido(e);
  e.sii.guionAccion.push(new ErrorSii('registro de aceptación/reclamo con código 99: algo raro', 'REGISTRO_99', true, true));
  const res = await accionar(r.id, { accion: 'ACD' });
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().codigo, 'REGISTRO_99');
  assert.equal(res.json().provisional, true);
  assert.match(res.json().error, /algo raro/);
  assert.equal((await recibido(r.id)).estado, 'recibido');
  assert.equal(e.deps.alertas.length, 1);
});

test('SII caído: 503, nada cambia, y al reintentar cuando vuelve funciona', async () => {
  const r = await crearRecibido(e);
  e.sii.guionAccion.push(caido());
  const res = await accionar(r.id, { accion: 'ACD' });
  assert.equal(res.statusCode, 503);
  assert.deepEqual([(await recibido(r.id)).estado, (await recibido(r.id)).accionSii], ['recibido', null]);
  assert.equal((await accionar(r.id, { accion: 'ACD' })).statusCode, 200);
  assert.equal((await recibido(r.id)).estado, 'aceptado');
});

test('«ya tiene acción» y el historial no se puede leer (SII caído): 503 y nada cambia', async () => {
  const r = await crearRecibido(e);
  e.sii.guionAccion.push(new ErrorSii('ya tiene', 'YA_TIENE_ACCION', false, true));
  e.sii.eventos = caido();
  assert.equal((await accionar(r.id, { accion: 'ACD' })).statusCode, 503);
  assert.equal((await recibido(r.id)).estado, 'recibido');
});

test('dos POST en paralelo: el SII se llama una sola vez y el otro recibe el 409 de la acción guardada o EN_CURSO', async () => {
  const r = await crearRecibido(e);
  const [a, b] = await Promise.all([accionar(r.id, { accion: 'ACD' }), accionar(r.id, { accion: 'ACD' })]);
  assert.equal(e.sii.acciones.length, 1);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409]);
  const perdedor = a.statusCode === 409 ? a : b;
  assert.ok(perdedor.json().codigo === 'EN_CURSO' || perdedor.json().accionSii === 'ACD');
  const g = await recibido(r.id);
  assert.deepEqual([g.estado, g.accionSii, g.accionEnCursoEl], ['aceptado', 'ACD', null]);
});

test('mientras una acción está en curso otra es 409 EN_CURSO sin llamar al SII; al terminar queda la primera', async () => {
  const r = await crearRecibido(e);
  let soltar!: () => void;
  const puerta = new Promise<void>((res) => (soltar = res));
  const original = e.sii.registrarAccion.bind(e.sii);
  e.sii.registrarAccion = async (...args: Parameters<typeof original>) => {
    await puerta;
    return original(...args);
  };
  const primera = accionar(r.id, { accion: 'ACD' });
  for (let i = 0; i < 100 && !(await recibido(r.id)).accionEnCursoEl; i++) await new Promise((x) => setTimeout(x, 20));
  assert.notEqual((await recibido(r.id)).accionEnCursoEl, null);
  const segunda = await accionar(r.id, { accion: 'RCD' });
  assert.equal(segunda.statusCode, 409);
  assert.equal(segunda.json().codigo, 'EN_CURSO');
  soltar();
  assert.equal((await primera).statusCode, 200);
  assert.equal(e.sii.acciones.length, 1);
  assert.deepEqual([(await recibido(r.id)).accionSii, (await recibido(r.id)).accionEnCursoEl], ['ACD', null]);
});

test('la marca de «en curso» se suelta en toda salida (503, 502, 422 del SII) y una marca vieja (> 5 min) no traba para siempre', async () => {
  const r = await crearRecibido(e);
  for (const err of [caido(), new ErrorSii('raro', 'REGISTRO_99', true, true), new ErrorSii('fuera', 'FUERA_DE_PLAZO', false, true)]) {
    e.sii.guionAccion.push(err);
    await accionar(r.id, { accion: 'ACD' });
    assert.equal((await recibido(r.id)).accionEnCursoEl, null, err.codigo);
  }
  // Una petición que murió sin soltar: reciente bloquea, vieja no.
  await prisma.recibido.update({ where: { id: r.id }, data: { accionEnCursoEl: new Date(AHORA.getTime() - 240_000) } }); // 4 min: aún cuenta (la llamada al SII puede tardar, con su reintento de token)
  e.sii.acciones.length = 0;
  assert.equal((await accionar(r.id, { accion: 'ACD' })).json().codigo, 'EN_CURSO');
  assert.equal(e.sii.acciones.length, 0);
  await prisma.recibido.update({ where: { id: r.id }, data: { accionEnCursoEl: new Date(AHORA.getTime() - 360_000) } }); // 6 min: caída
  assert.equal((await accionar(r.id, { accion: 'ACD' })).statusCode, 200);
  assert.equal(e.sii.acciones.length, 1);
});

test('si el SII aceptó pero otro proceso ya guardó una acción distinta: 409 con la guardada y una alerta (no un 200 falso)', async () => {
  const r = await crearRecibido(e);
  const original = e.sii.registrarAccion.bind(e.sii);
  e.sii.registrarAccion = async (...args: Parameters<typeof original>) => {
    // El trabajo diario descubre en ese instante una acción hecha por otra vía.
    await prisma.recibido.update({ where: { id: r.id }, data: { accionSii: 'RCD', accionEl: new Date('2026-12-05T10:00:00Z'), estado: 'reclamado' } });
    return original(...args);
  };
  const res = await accionar(r.id, { accion: 'ACD' });
  assert.equal(res.statusCode, 409);
  assert.deepEqual([res.json().estado, res.json().accionSii], ['reclamado', 'RCD']);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].detalle, /ACD/);
  assert.equal((await recibido(r.id)).accionEnCursoEl, null);
});

test('el SII registró la acción pero se perdió la respuesta (503): al reintentar es «ya tiene acción» y el 409 trae la acción real', async () => {
  const r = await crearRecibido(e);
  e.sii.guionAccion.push(caido()); // la llamada llegó al SII, la respuesta no
  assert.equal((await accionar(r.id, { accion: 'ACD' })).statusCode, 503);
  e.sii.guionAccion.push(new ErrorSii('el documento ya tiene una acción registrada (código 7)', 'YA_TIENE_ACCION', false, true));
  e.sii.eventos = [{ accion: 'ACD', fecha: new Date('2026-12-06T11:59:00Z') }];
  const res = await accionar(r.id, { accion: 'ACD' });
  assert.equal(res.statusCode, 409);
  // 409 con la acción pedida = éxito: así lo documenta operacion.md.
  assert.deepEqual([res.json().estado, res.json().accionSii], ['aceptado', 'ACD']);
});

test('sin ?ambiente= la lista trae los dos ambientes (un proveedor real recibido con la empresa en certificación no se esconde) y cada ítem dice el suyo', async () => {
  const real = await crearRecibido(e, { ambiente: 'produccion', fechaEmision: new Date('2026-12-03'), montoTotal: 9007199254740993n });
  const prueba = await crearRecibido(e, { ambiente: 'certificacion', fechaEmision: new Date('2026-12-02') });
  const r = await get(`/v1/empresas/${RUT}/recibidos`);
  const j = r.json();
  assert.deepEqual(j.recibidos.map((x: { id: string; ambiente: string }) => [x.id, x.ambiente]), [[real.id, 'produccion'], [prueba.id, 'certificacion']]);
  // El monto sale exacto en el texto (JSON.parse lo redondearía).
  assert.match(r.body, /"montoTotal":9007199254740993/);
  assert.deepEqual((await get(`/v1/empresas/${RUT}/recibidos?ambiente=produccion`)).json().recibidos.map((x: { id: string }) => x.id), [real.id]);
  assert.deepEqual((await get(`/v1/empresas/${RUT}/recibidos?ambiente=certificacion`)).json().recibidos.map((x: { id: string }) => x.id), [prueba.id]);
  const d = await get(`/v1/empresas/${RUT}/recibidos/${real.id}`);
  assert.match(d.body, /"montoTotal":9007199254740993/);
  assert.equal(d.json().ambiente, 'produccion');
});

test('token vencido al registrar la acción: se invalida, se pide otro y se reintenta una sola vez (200)', async () => {
  const r = await crearRecibido(e);
  e.sii.guionAccion.push(tokenVencidoReclamos());
  const res = await accionar(r.id, { accion: 'ACD' });
  assert.equal(res.statusCode, 200);
  assert.equal(e.sii.tokensInvalidados, 1);
  assert.equal(e.sii.acciones.length, 2); // el que falló por el token y el reintento
  assert.equal((await recibido(r.id)).accionSii, 'ACD');
});

test('token vencido que se repite tras renovarlo: no insiste (502/503 como antes) y la marca se suelta', async () => {
  const r = await crearRecibido(e);
  e.sii.guionAccion.push(tokenVencidoReclamos(), tokenVencidoReclamos());
  const res = await accionar(r.id, { accion: 'ACD' });
  assert.ok([502, 503].includes(res.statusCode), String(res.statusCode));
  assert.equal(e.sii.tokensInvalidados, 1);
  assert.equal((await recibido(r.id)).accionEnCursoEl, null);
});
