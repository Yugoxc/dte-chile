import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import type { EventoDocumentoRecibido } from '../../src/notificaciones/webhooks';
import { ErrorSii } from '../../src/sii/errores';
import { vigilarPlazos } from '../../src/trabajos/vigilar-plazos';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { caido, crearEscenario, tokenVencidoReclamos, type EscenarioWorker } from '../ayudas/escenario';
import { crearRecibido } from '../ayudas/recibido';

const prisma = prismaDePrueba();
let e: EscenarioWorker;
let avisos: { rut: string; evento: EventoDocumentoRecibido }[];
const dia = 86_400_000;
const AHORA = new Date('2026-12-06T12:00:00Z');
const hace = (dias: number) => new Date(AHORA.getTime() - dias * dia);
const en = (dias: number) => new Date(AHORA.getTime() + dias * dia);

beforeEach(async () => {
  await limpiarBd(prisma);
  await e?.deps.prisma.$disconnect();
  e = await crearEscenario();
  avisos = [];
  e.deps.notificarRecibido = async (rut, evento) => void avisos.push({ rut, evento });
});
after(async () => {
  await e?.deps.prisma.$disconnect();
  await prisma.$disconnect();
});

const recibido = (id: string) => prisma.recibido.findUniqueOrThrow({ where: { id } });

test('completa la fecha de recepción y el plazo (+8 días corridos) sin avisar si falta más de 2 días', async () => {
  const r = await crearRecibido(e, { creadoEl: hace(1) });
  e.sii.fechaRecepcion = hace(1);
  const res = await vigilarPlazos(e.deps);
  assert.equal(res.fechasCompletadas, 1);
  const g = await recibido(r.id);
  assert.equal(g.fechaRecepcionSii?.toISOString(), hace(1).toISOString());
  assert.equal(g.plazoVenceEl?.toISOString(), en(7).toISOString());
  assert.equal(g.estado, 'recibido');
  assert.equal(avisos.length, 0);
  assert.equal(e.deps.alertas.length, 0);
});

test('a 2 días del vencimiento repite el webhook con el plazo y alerta una sola vez', async () => {
  const plazo = en(2);
  const r = await crearRecibido(e, { creadoEl: hace(6), fechaRecepcionSii: hace(6), plazoVenceEl: plazo });
  await vigilarPlazos(e.deps);
  await vigilarPlazos(e.deps);
  assert.equal(avisos.length, 1);
  assert.equal(avisos[0].rut, e.empresa.rut);
  assert.deepEqual(avisos[0].evento, {
    tipo: 'documento_recibido', recibidoId: r.id, ambiente: r.ambiente, emisorRut: r.emisorRut, documentoTipo: 33, folio: r.folio, montoTotal: 119000n, plazoVenceEl: plazo.toISOString(),
  });
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].asunto, /por vencer/);
  assert.equal((await recibido(r.id)).estado, 'recibido');
});

test('si la fecha se completa en la misma corrida, el aviso y el vencimiento se evalúan con ella', async () => {
  // El SII lo recibió hace 6,5 días: vence en 1,5. Sin fecha guardada antes de correr.
  const recepcion = new Date(AHORA.getTime() - 6.5 * dia);
  await crearRecibido(e, { creadoEl: hace(6) });
  e.sii.fechaRecepcion = recepcion;
  const res = await vigilarPlazos(e.deps);
  assert.deepEqual([res.fechasCompletadas, res.avisos], [1, 1]);
  assert.equal(avisos[0].evento.plazoVenceEl, new Date(recepcion.getTime() + 8 * dia).toISOString());
});

test('vencido sin acción y sin eventos en el SII: aceptado tácito con auditoría', async () => {
  const r = await crearRecibido(e, { creadoEl: hace(10), fechaRecepcionSii: hace(9), plazoVenceEl: hace(1) });
  e.sii.eventos = [];
  const res = await vigilarPlazos(e.deps);
  assert.equal(res.aceptadosTacitos, 1);
  const g = await recibido(r.id);
  assert.deepEqual([g.estado, g.accionSii], ['aceptado_tacito', null]);
  assert.equal(await prisma.auditoria.count({ where: { accion: 'recibido_aceptado_tacito' } }), 1);
  // Ya no se vigila: otra corrida no repite nada.
  const otra = await vigilarPlazos(e.deps);
  assert.equal(otra.revisados, 0);
});

test('vencido pero alguien actuó por otra vía: se guarda esa acción real y NO queda tácito', async () => {
  const r = await crearRecibido(e, { creadoEl: hace(10), fechaRecepcionSii: hace(9), plazoVenceEl: hace(1) });
  e.sii.eventos = [{ accion: 'ACD', fecha: hace(4) }, { accion: 'RCD', fecha: hace(3) }];
  const res = await vigilarPlazos(e.deps);
  assert.deepEqual([res.accionesDescubiertas, res.aceptadosTacitos], [1, 0]);
  const g = await recibido(r.id);
  assert.deepEqual([g.estado, g.accionSii], ['reclamado', 'RCD']);
  assert.equal(g.accionEl?.toISOString(), hace(3).toISOString());
});

test('vencido y el historial del SII falla: no cambia nada y se reintenta en la siguiente corrida', async () => {
  const r = await crearRecibido(e, { creadoEl: hace(10), fechaRecepcionSii: hace(9), plazoVenceEl: hace(1) });
  e.sii.eventos = caido();
  const mal = await vigilarPlazos(e.deps);
  assert.deepEqual([mal.errores, mal.aceptadosTacitos], [1, 0]);
  assert.equal((await recibido(r.id)).estado, 'recibido');
  e.sii.eventos = [];
  const bien = await vigilarPlazos(e.deps);
  assert.equal(bien.aceptadosTacitos, 1);
  assert.equal((await recibido(r.id)).estado, 'aceptado_tacito');
});

test('vencido con eventos que no son ninguna acción conocida: no se acepta tácitamente y se alerta una vez', async () => {
  const r = await crearRecibido(e, { creadoEl: hace(10), fechaRecepcionSii: hace(9), plazoVenceEl: hace(1) });
  e.sii.eventos = [{ accion: 'XYZ', fecha: hace(2) }];
  await vigilarPlazos(e.deps);
  await vigilarPlazos(e.deps);
  assert.equal((await recibido(r.id)).estado, 'recibido');
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].detalle, /XYZ/);
});

test('el SII sigue sin registrar el documento: a los 3 días alerta una vez, la fecha queda null y jamás pasa a tácito', async () => {
  const joven = await crearRecibido(e, { creadoEl: hace(2) });
  const viejo = await crearRecibido(e, { creadoEl: hace(30) }); // aunque lleve un mes
  e.sii.fechaRecepcion = null;
  e.sii.eventos = []; // si por error se consultara el historial, todo se vería «sin acción»
  const a = await vigilarPlazos(e.deps);
  await vigilarPlazos(e.deps);
  assert.equal(a.sinRecepcionSii, 1);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].detalle, /El SII no registra la recepción de este documento: puede no ser legítimo/);
  assert.match(e.deps.alertas[0].detalle, new RegExp(viejo.id));
  for (const x of [joven, viejo]) {
    const g = await recibido(x.id);
    assert.deepEqual([g.estado, g.fechaRecepcionSii, g.plazoVenceEl], ['recibido', null, null]);
  }
  assert.ok('sinRecepcionSii' in ((await recibido(viejo.id)).alertas as object));
  assert.ok(!('sinRecepcionSii' in ((await recibido(joven.id)).alertas as object)));
});

test('un error al consultar la fecha de una fila no frena a las demás ni lanza', async () => {
  const a = await crearRecibido(e, { creadoEl: hace(1) });
  e.sii.fechaRecepcion = caido();
  const res = await vigilarPlazos(e.deps);
  assert.equal(res.errores, 1);
  assert.equal((await recibido(a.id)).fechaRecepcionSii, null);
});

test('no toca lo que ya tiene acción ni lo reclamado', async () => {
  await crearRecibido(e, { estado: 'aceptado', accionSii: 'ACD', plazoVenceEl: hace(1), fechaRecepcionSii: hace(9) });
  const res = await vigilarPlazos(e.deps);
  assert.equal(res.revisados, 0);
  assert.equal(e.sii.ambientes.length, 0);
});

test('pasado el plazo exacto pero antes de la medianoche de Chile del 8.º día: no se toca el historial ni se acepta tácitamente', async () => {
  // Plazo exacto: 6-dic 09:00Z (06:00 en Chile). El corte local es el 7-dic 00:00 de Chile = 03:00Z.
  const r = await crearRecibido(e, { creadoEl: hace(10), fechaRecepcionSii: hace(8), plazoVenceEl: new Date(AHORA.getTime() - 3 * 3_600_000) });
  e.sii.eventos = caido(); // si se consultara, contaría un error
  const antes = await vigilarPlazos(e.deps);
  assert.deepEqual([antes.errores, antes.aceptadosTacitos], [0, 0]);
  assert.equal((await recibido(r.id)).estado, 'recibido');
  e.sii.eventos = [];
  e.deps.reloj = () => new Date('2026-12-07T02:59:59Z');
  assert.equal((await vigilarPlazos(e.deps)).aceptadosTacitos, 0);
  e.deps.reloj = () => new Date('2026-12-07T03:00:00Z');
  assert.equal((await vigilarPlazos(e.deps)).aceptadosTacitos, 1);
  assert.equal((await recibido(r.id)).estado, 'aceptado_tacito');
});

test('con tope por corrida, los que tienen plazo van primero y la basura sin recepción del SII no los deja sin revisar', async () => {
  for (let i = 0; i < 3; i++) await crearRecibido(e, { creadoEl: hace(30 + i), alertas: { sinRecepcionSii: hace(20).toISOString() } });
  const legitimo = await crearRecibido(e, { creadoEl: hace(10), fechaRecepcionSii: hace(9), plazoVenceEl: hace(1) });
  e.sii.fechaRecepcion = null;
  e.sii.eventos = [];
  const res = await vigilarPlazos(e.deps, { maxPorCorrida: 2 });
  assert.equal(res.revisados, 2);
  assert.equal((await recibido(legitimo.id)).estado, 'aceptado_tacito');
});

test('el aviso de plazo de un recibido de producción lleva ambiente produccion', async () => {
  const plazo = en(2);
  const r = await crearRecibido(e, { creadoEl: hace(6), fechaRecepcionSii: hace(6), plazoVenceEl: plazo, ambiente: 'produccion' });
  await vigilarPlazos(e.deps);
  assert.equal(avisos[0].evento.ambiente, 'produccion');
  assert.equal(r.ambiente, 'produccion');
});

test('token vencido en el servicio de reclamos al pedir la fecha: se invalida, se pide otro y se reintenta una sola vez', async () => {
  const r = await crearRecibido(e, { creadoEl: hace(1) });
  e.sii.guionFecha.push(tokenVencidoReclamos(), hace(1));
  const res = await vigilarPlazos(e.deps);
  assert.equal(e.sii.tokensInvalidados, 1);
  assert.deepEqual([res.fechasCompletadas, res.errores], [1, 0]);
  assert.ok((await recibido(r.id)).plazoVenceEl);
});

test('si el reintento con token nuevo también falla, no insiste: queda para mañana y se invalida una sola vez', async () => {
  await crearRecibido(e, { creadoEl: hace(1) });
  e.sii.guionFecha.push(tokenVencidoReclamos(), tokenVencidoReclamos());
  const res = await vigilarPlazos(e.deps);
  assert.equal(e.sii.tokensInvalidados, 1);
  assert.equal(res.errores, 1);
});

test('token vencido al leer el historial de un documento vencido: se renueva y NO queda sin leer', async () => {
  const r = await crearRecibido(e, { creadoEl: hace(10), fechaRecepcionSii: hace(9), plazoVenceEl: hace(1) });
  e.sii.guionEventos.push(tokenVencidoReclamos(), []);
  const res = await vigilarPlazos(e.deps);
  assert.equal(e.sii.tokensInvalidados, 1);
  assert.equal(res.aceptadosTacitos, 1);
  assert.equal((await recibido(r.id)).estado, 'aceptado_tacito');
});

test('otro fallo SOAP que no habla del token no invalida nada', async () => {
  await crearRecibido(e, { creadoEl: hace(1) });
  e.sii.guionFecha.push(new ErrorSii('falla SOAP: algo raro', 'SOAP_FAULT', true));
  await vigilarPlazos(e.deps);
  assert.equal(e.sii.tokensInvalidados, 0);
});
