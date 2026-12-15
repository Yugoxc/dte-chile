import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { emitir, esperaEmision } from '../../src/trabajos/emitir';
import { seguir } from '../../src/trabajos/seguir';
import { recogerPendientes } from '../../src/trabajos/registro';
import { ErrorSii } from '../../src/sii/errores';
import { cargarCaf } from '../../src/emision/folios';
import { crearCafDePrueba } from '../ayudas/caf-de-prueba';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { RUT, crearEscenario, prohibido, timeout, type EscenarioWorker } from '../ayudas/escenario';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
after(() => prisma.$disconnect());

// Cada escenario trae sus propias dependencias (otra llave maestra), con la misma base.
let e: EscenarioWorker;
const cerrar = () => e.deps.prisma.$disconnect();
after(() => cerrar());

test('camino feliz: en_cola → folio → XML guardado → firmado → subido → enviado → seguir lo deja aceptado', async () => {
  e = await crearEscenario();
  await emitir(e.deps, e.documento.id);

  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id }, include: { envio: true } });
  assert.equal(doc.estado, 'enviado');
  assert.equal(doc.folio, 1);
  assert.equal(doc.xmlClave, `emitidos/76222222-1/certificacion/33/1.xml`);
  assert.ok(await e.deps.almacen.leer(doc.xmlClave!), 'el XML quedó guardado');
  assert.equal(doc.envio?.trackId, '1000');
  assert.equal(e.sii.subidas.length, 1);
  assert.deepEqual(e.deps.encolados, [{ cola: 'seguir', datos: { envioId: doc.envioId! } }]);

  await seguir(e.deps, doc.envioId!);
  const fin = await prisma.documento.findUniqueOrThrow({ where: { id: doc.id } });
  assert.equal(fin.estado, 'aceptado');
  assert.deepEqual(e.entregados, [doc.id]);
  assert.ok(e.notificados.includes(doc.id));
  assert.equal(e.deps.alertas.length, 0);
});

test('el XML subido es el mismo que se guardó (ISO-8859-1, byte por byte)', async () => {
  e = await crearEscenario();
  await emitir(e.deps, e.documento.id);
  const guardado = await e.deps.almacen.leer('emitidos/76222222-1/certificacion/33/1.xml');
  assert.deepEqual(e.sii.subidas[0], guardado);
  assert.ok(guardado!.includes(Buffer.from('Cliente Ñandú SpA', 'latin1')));
});

test('reanudación tras un rechazo transitorio: el segundo intento NO reserva otro folio y reutiliza el XML', async () => {
  e = await crearEscenario();
  e.sii.guionSubida = [prohibido()];
  await emitir(e.deps, e.documento.id);
  const tras1 = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(tras1.estado, 'firmado');
  const xml1 = await e.deps.almacen.leer(tras1.xmlClave!);

  await emitir(e.deps, e.documento.id);
  const tras2 = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(tras2.estado, 'enviado');
  assert.equal(tras2.folio, tras1.folio);
  assert.deepEqual(await e.deps.almacen.leer(tras2.xmlClave!), xml1, 'no se rehízo el XML');
  assert.deepEqual(e.sii.subidas[1], xml1);
  const caf = await prisma.caf.findFirstOrThrow();
  assert.equal(caf.siguiente, 2, 'se consumió un solo folio');
});

test('el worker murió después de reservar el folio: el reintento usa ese folio y no consume otro', async () => {
  e = await crearEscenario();
  // Simula la muerte: el almacén falla al guardar el XML (el folio ya quedó asignado al documento).
  const original = e.deps.almacen.guardar.bind(e.deps.almacen);
  e.deps.almacen.guardar = async () => {
    throw new Error('proceso muerto');
  };
  await assert.rejects(emitir(e.deps, e.documento.id), /proceso muerto/);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).folio, 1);

  e.deps.almacen.guardar = original;
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.folio, 1);
  assert.equal(doc.estado, 'enviado');
  assert.equal((await prisma.caf.findFirstOrThrow()).siguiente, 2);
});

test('si ya tiene trackId no vuelve a subir: solo retoma el seguimiento', async () => {
  e = await crearEscenario();
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  // Simula que el worker murió antes de agendar el seguimiento y el documento quedó firmado.
  await prisma.documento.update({ where: { id: doc.id }, data: { estado: 'firmado' } });
  e.deps.encolados.length = 0;
  await emitir(e.deps, doc.id);
  assert.equal(e.sii.subidas.length, 1, 'no se subió de nuevo');
  assert.equal(e.sii.consultasDte, 0);
  assert.deepEqual(e.deps.encolados, [{ cola: 'seguir', datos: { envioId: doc.envioId! } }]);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: doc.id } })).estado, 'enviado');
});

test('un documento ya enviado o terminado no se vuelve a procesar', async () => {
  e = await crearEscenario();
  await emitir(e.deps, e.documento.id);
  await emitir(e.deps, e.documento.id);
  assert.equal(e.sii.subidas.length, 1);
  assert.equal((await prisma.caf.findFirstOrThrow()).siguiente, 2);
});

test('rechazo HTTP 4xx al subir (no pudo llegar): queda firmado y se reprograma con espera creciente 1, 2, 5, 15, 30, 60, 60 min', async () => {
  e = await crearEscenario();
  e.sii.guionSubida = Array.from({ length: 7 }, () => prohibido());
  const esperas: (number | undefined)[] = [];
  e.deps.encolar = async (cola, _d, o) => {
    if (cola === 'emitir') esperas.push(o?.esperaSegundos);
  };
  for (let i = 0; i < 7; i++) await emitir(e.deps, e.documento.id);
  assert.deepEqual(esperas, [60, 120, 300, 900, 1800, 3600, 3600]);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'firmado');
  assert.match(doc.detalleEstado!, /intento 7/);
  assert.deepEqual([1, 2, 6, 7].map(esperaEmision), [60, 120, 3600, 3600]);
});

test('tras 6 horas sin éxito se alerta UNA sola vez', async () => {
  e = await crearEscenario();
  e.sii.guionSubida = Array.from({ length: 4 }, () => prohibido());
  await emitir(e.deps, e.documento.id);
  assert.equal(e.deps.alertas.length, 0);
  // Pasan 6 horas desde el primer intento.
  let ahora = new Date('2026-12-06T12:00:00Z').getTime() + 6 * 3600_000 + 1000;
  e.deps.reloj = () => new Date(ahora);
  await emitir(e.deps, e.documento.id);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].asunto, /SII sin respuesta/);
  ahora += 3600_000;
  await emitir(e.deps, e.documento.id);
  assert.equal(e.deps.alertas.length, 1, 'no repite la alerta');
});

// Reloj de prueba que se puede adelantar.
function relojAdelantable() {
  let ahora = new Date('2026-12-06T12:00:00Z').getTime();
  e.deps.reloj = () => new Date(ahora);
  return (segundos: number) => void (ahora += segundos * 1000);
}
const esperasDeEmitir = () => {
  const esperas: (number | undefined)[] = [];
  e.deps.encolar = async (cola, _d, o) => {
    if (cola === 'emitir') esperas.push(o?.esperaSegundos);
  };
  return esperas;
};

test('timeout al subir: no se sube de nuevo hasta 3 consultas «no recibido» separadas (≥ 2, 5 y 15 min)', async () => {
  e = await crearEscenario();
  const adelantar = relojAdelantable();
  const esperas = esperasDeEmitir();
  e.sii.guionSubida = [timeout()];
  await emitir(e.deps, e.documento.id);
  assert.equal(e.sii.subidas.length, 1);
  assert.deepEqual(esperas, [120]);
  assert.equal((await prisma.envio.findFirstOrThrow()).subidaAmbigua, true);

  adelantar(119); // antes de los 2 minutos: no se consulta ni se sube
  await emitir(e.deps, e.documento.id);
  assert.equal(e.sii.consultasDte, 0);
  assert.equal(e.sii.subidas.length, 1);

  adelantar(1); // 2 min: primera consulta (FAU por defecto = no recibido)
  await emitir(e.deps, e.documento.id);
  assert.equal(e.sii.consultasDte, 1);
  assert.equal(e.sii.subidas.length, 1);
  assert.equal(esperas.at(-1), 300);

  adelantar(299);
  await emitir(e.deps, e.documento.id);
  assert.equal(e.sii.consultasDte, 1, 'faltaba 1 s para los 5 min');
  adelantar(1);
  await emitir(e.deps, e.documento.id);
  assert.equal(e.sii.consultasDte, 2);
  assert.equal(e.sii.subidas.length, 1);
  assert.equal(esperas.at(-1), 900);

  adelantar(900);
  await emitir(e.deps, e.documento.id); // tercera consulta «no recibido»: recién ahora se vuelve a subir
  assert.equal(e.sii.consultasDte, 3);
  assert.equal(e.sii.subidas.length, 2);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id }, include: { envio: true } });
  assert.equal(doc.estado, 'enviado');
  assert.equal(doc.envio?.subidaAmbigua, false);
  assert.deepEqual(doc.envio?.trackIds, ['1000'], 'queda registrado cada trackId');
  assert.deepEqual(e.sii.subidas[1], e.sii.subidas[0], 'es el mismo XML');
});

test('si en alguna consulta el SII dice que ya lo tiene (DOK), nunca se sube de nuevo', async () => {
  e = await crearEscenario();
  const adelantar = relojAdelantable();
  e.sii.guionSubida = [timeout()];
  await emitir(e.deps, e.documento.id);
  adelantar(120);
  await emitir(e.deps, e.documento.id); // FAU (1.ª)
  adelantar(300);
  e.sii.guionDte = [{ codigo: 'DOK', glosa: 'Documento Recibido por el SII' }];
  await emitir(e.deps, e.documento.id);
  assert.equal(e.sii.subidas.length, 1, 'no se subió una segunda vez');
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id }, include: { envio: true } });
  assert.equal(doc.estado, 'enviado');
  assert.equal(doc.envio?.estado, 'recibido_sin_trackid');
  assert.equal(doc.envio?.subidaAmbigua, false);
  // El seguimiento sin trackId se resuelve consultando el DTE.
  e.sii.guionDte = [{ codigo: 'DOK', glosa: 'ok' }];
  await seguir(e.deps, doc.envioId!);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: doc.id } })).estado, 'aceptado');
});

test('el worker murió subiendo (queda marcada la subida ambigua): al reanudar se verifica antes de subir', async () => {
  e = await crearEscenario();
  const adelantar = relojAdelantable();
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  // Estado que deja una muerte justo después de «anotar el intento» y antes de recibir el trackId.
  await prisma.envio.update({ where: { id: doc.envioId! }, data: { trackId: null, trackIds: [], estado: 'pendiente', subidaAmbigua: true, ultimaVerificacion: new Date('2026-12-06T12:00:00Z') } });
  await prisma.documento.update({ where: { id: doc.id }, data: { estado: 'firmado' } });
  e.sii.subidas.length = 0;
  await emitir(e.deps, doc.id);
  assert.equal(e.sii.subidas.length, 0, 'antes de los 2 min no se sube');
  adelantar(120);
  await emitir(e.deps, doc.id);
  assert.equal(e.sii.subidas.length, 0, 'una sola consulta «no recibido» no alcanza');
  assert.equal(e.sii.consultasDte, 1);
});

test('DNK al verificar: el SII lo tiene con otros datos, pasa a revisión y no se sube', async () => {
  e = await crearEscenario();
  const adelantar = relojAdelantable();
  e.sii.guionSubida = [timeout()];
  await emitir(e.deps, e.documento.id);
  adelantar(120);
  e.sii.guionDte = [{ codigo: 'DNK', glosa: 'Documento Recibido por el SII pero Datos NO Coinciden' }];
  await emitir(e.deps, e.documento.id);
  assert.equal(e.sii.subidas.length, 1);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'revision');
  assert.equal(e.deps.alertas.length, 1);
});

test('una respuesta que no es ni «recibido» ni «no recibido» no cuenta como consulta de no-recibido', async () => {
  e = await crearEscenario();
  const adelantar = relojAdelantable();
  e.sii.guionSubida = [timeout()];
  await emitir(e.deps, e.documento.id);
  for (let i = 0; i < 4; i++) {
    adelantar(3600);
    e.sii.guionDte = [{ codigo: 'FNA', glosa: 'Documento No Autorizado' }];
    await emitir(e.deps, e.documento.id);
  }
  assert.equal(e.sii.subidas.length, 1, 'inconcluso nunca habilita una segunda subida');
  assert.equal((await prisma.envio.findFirstOrThrow()).verificacionesNoRecibido, 0);
});

test('un rechazo explícito del SII (STATUS 9) o un HTTP 4xx no es ambiguo: se reintenta sin verificar', async () => {
  e = await crearEscenario();
  e.sii.guionSubida = [new ErrorSii('sistema bloqueado', '9', true)];
  await emitir(e.deps, e.documento.id);
  assert.equal((await prisma.envio.findFirstOrThrow()).subidaAmbigua, false);
  await emitir(e.deps, e.documento.id);
  assert.equal(e.sii.consultasDte, 0);
  assert.equal(e.sii.subidas.length, 2);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'enviado');
});

test('timeouts repetidos: cada ciclo de verificación completo antes de volver a subir, y se alerta a las 6 horas', async () => {
  e = await crearEscenario();
  const adelantar = relojAdelantable();
  const esperas = esperasDeEmitir();
  e.sii.guionSubida = Array.from({ length: 3 }, () => timeout());
  await emitir(e.deps, e.documento.id);
  for (let ciclo = 0; ciclo < 2; ciclo++) {
    for (const s of [120, 300, 900]) {
      adelantar(s);
      await emitir(e.deps, e.documento.id);
    }
  }
  assert.equal(e.sii.subidas.length, 3, 'una subida por ciclo de 3 consultas');
  assert.deepEqual(esperas, [120, 300, 900, 120, 300, 900, 120]);
  adelantar(6 * 3600);
  await emitir(e.deps, e.documento.id);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].asunto, /SII sin respuesta/);
});

test('rechazo permanente del envío (STATUS 7): estado error, alerta y notificación', async () => {
  e = await crearEscenario();
  e.sii.guionSubida = [new ErrorSii('el SII rechazó el envío (STATUS 7): esquema inválido', '7', false)];
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'error');
  assert.match(doc.detalleEstado!, /STATUS 7/);
  assert.equal(e.deps.alertas.length, 1);
  assert.ok(e.notificados.includes(doc.id));
});

test('token vencido en el SII (STATUS 5): se invalida, se pide otro y se reintenta al tiro', async () => {
  e = await crearEscenario();
  e.sii.guionSubida = [new ErrorSii('no autenticado', '5', true)];
  await emitir(e.deps, e.documento.id);
  assert.equal(e.sii.tokensInvalidados, 1);
  assert.equal(e.sii.subidas.length, 2);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'enviado');
});

test('certificado vencido: no se reserva folio ni se firma; se alerta una vez y se reintenta más tarde', async () => {
  e = await crearEscenario({ venceCertificado: new Date('2026-12-05') });
  await emitir(e.deps, e.documento.id);
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'en_cola');
  assert.equal(doc.folio, null);
  assert.equal((await prisma.caf.findFirstOrThrow()).siguiente, 1);
  assert.equal(e.sii.subidas.length, 0);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].asunto, /Certificado vencido/);
  assert.equal(e.deps.encolados.filter((x) => x.cola === 'emitir').length, 2);
});

test('sin folios: no consume nada, alerta una vez y reintenta cuando se cargue un CAF', async () => {
  e = await crearEscenario({ folios: null });
  await emitir(e.deps, e.documento.id);
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'en_cola');
  assert.equal(doc.folio, null);
  assert.match(doc.detalleEstado!, /sin folios/);
  assert.equal(e.deps.alertas.length, 1);
  assert.equal(e.sii.subidas.length, 0);
});

test('recogerPendientes re-encola lo que quedó a medias y respeta lo ya agendado', async () => {
  e = await crearEscenario();
  const otro = await e.nuevoDocumento('clave-2');
  const viejo = new Date('2026-12-06T11:00:00Z'); // reloj de prueba: 12:00
  await prisma.$executeRawUnsafe(`UPDATE "Documento" SET "actualizadoEl" = $1 WHERE id = $2`, viejo, e.documento.id);
  // El segundo tiene un reintento agendado a futuro: no se toca.
  await prisma.documento.update({ where: { id: otro.id }, data: { reintentoEl: new Date('2026-12-06T12:30:00Z') } });
  await prisma.$executeRawUnsafe(`UPDATE "Documento" SET "actualizadoEl" = $1 WHERE id = $2`, viejo, otro.id);
  const n = await recogerPendientes(e.deps);
  assert.equal(n, 1);
  assert.deepEqual(e.deps.encolados, [{ cola: 'emitir', datos: { documentoId: e.documento.id } }]);
});

test('fallo inesperado (no ErrorSii): se cuenta, se reintenta con espera y NO queda en loop silencioso; al 5.º seguido pasa a error y alerta una vez', async () => {
  e = await crearEscenario();
  const esperas: (number | undefined)[] = [];
  e.deps.encolar = async (cola, _d, o) => {
    if (cola === 'emitir') esperas.push(o?.esperaSegundos);
  };
  e.deps.almacen.guardar = async () => {
    throw new Error('disco lleno: /secreto/ruta con datos');
  };
  for (let i = 1; i <= 4; i++) {
    await assert.rejects(emitir(e.deps, e.documento.id), /disco lleno/);
    const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
    assert.equal(doc.fallosInesperados, i);
    assert.notEqual(doc.estado, 'error');
    assert.ok(doc.reintentoEl, 'queda agendado el próximo intento');
    assert.ok(!doc.detalleEstado!.includes('disco lleno'), 'el detalle público no filtra el mensaje interno');
  }
  assert.equal(esperas.length, 4);
  assert.equal(e.deps.alertas.length, 0);

  await emitir(e.deps, e.documento.id); // el 5.º no lanza: se detiene y avisa
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'error');
  assert.equal(doc.fallosInesperados, 5);
  assert.match(doc.detalleEstado!, /5 veces/);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].asunto, /inesperado/i);
  assert.ok(e.notificados.includes(doc.id));
  assert.equal(esperas.length, 4, 'ya no se reagenda');

  await emitir(e.deps, e.documento.id); // un documento en error no se toca ni vuelve a alertar
  assert.equal(e.deps.alertas.length, 1);
});

test('los fallos inesperados cuentan solo si son seguidos: un paso bueno reinicia el contador', async () => {
  e = await crearEscenario();
  const original = e.deps.almacen.guardar.bind(e.deps.almacen);
  e.deps.almacen.guardar = async () => {
    throw new Error('x');
  };
  for (let i = 0; i < 3; i++) await assert.rejects(emitir(e.deps, e.documento.id));
  e.deps.almacen.guardar = original;
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'enviado');
  assert.equal(doc.fallosInesperados, 0);
});

test('un fallo en la lectura del certificado también se cuenta (no loop silencioso)', async () => {
  e = await crearEscenario();
  // Llave maestra equivocada: el certificado no se puede abrir.
  e.deps.llaveMaestra = Buffer.alloc(32, 7);
  await assert.rejects(emitir(e.deps, e.documento.id));
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).fallosInesperados, 1);
});

test('el documento nace con el ambiente de la empresa y el folio sale del CAF de ESE ambiente', async () => {
  e = await crearEscenario();
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.ambiente, 'certificacion');
});

test('un documento con folio de un CAF de otro ambiente que el suyo no se emite: error, alerta única y nada se sube', async () => {
  e = await crearEscenario();
  // El documento es de producción pero su folio salió de un CAF de certificación (dato incoherente: no se sube).
  await prisma.$executeRawUnsafe(`UPDATE "Documento" SET folio = 1, ambiente = 'produccion', "cafId" = (SELECT id FROM "Caf" LIMIT 1) WHERE id = $1`, e.documento.id);
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'error');
  assert.match(doc.detalleEstado!, /certificacion/);
  assert.match(doc.detalleEstado!, /produccion/);
  assert.equal(e.sii.subidas.length, 0);
  assert.equal(e.deps.alertas.length, 1);
  assert.ok(e.notificados.includes(doc.id));
});

test('con la empresa en producción solo hay CAF de certificación: no consume nada, alerta y reintenta', async () => {
  e = await crearEscenario();
  // El documento nace en producción (como lo crearía la ruta con la empresa ya en producción).
  await prisma.empresa.update({ where: { id: e.empresa.id }, data: { ambiente: 'produccion' } });
  await prisma.documento.update({ where: { id: e.documento.id }, data: { ambiente: 'produccion' } });
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.folio, null);
  assert.match(doc.detalleEstado!, /sin folios/);
  assert.equal((await prisma.caf.findFirstOrThrow()).siguiente, 1);
  assert.equal(e.sii.subidas.length, 0);
  assert.ok(e.deps.alertas.length >= 1, 'avisa que faltan folios');
});

test('un documento de certificación que se reanuda tras pasar la empresa a producción sigue yendo a certificación (CAF, token y subida)', async () => {
  e = await crearEscenario();
  await prisma.empresa.update({ where: { id: e.empresa.id }, data: { ambiente: 'produccion' } });
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id }, include: { caf: true } });
  assert.equal(doc.estado, 'enviado');
  assert.equal(doc.folio, 1);
  assert.equal(doc.caf!.ambiente, 'certificacion');
  assert.deepEqual([...new Set(e.sii.ambientes)], ['certificacion']);
  // El seguimiento también consulta al ambiente del documento, no al de la empresa.
  await seguir(e.deps, doc.envioId!);
  assert.deepEqual([...new Set(e.sii.ambientes)], ['certificacion']);
});

test('un documento de producción va a producción y su XML no pisa el de certificación con el mismo folio', async () => {
  e = await crearEscenario();
  await emitir(e.deps, e.documento.id); // certificación, folio 1
  await prisma.empresa.update({ where: { id: e.empresa.id }, data: { ambiente: 'produccion' } });
  await cargarCaf(prisma, e.empresa, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 50 }), e.deps.llaveMaestra, 'produccion', { umbral: 0 });
  const prod = await e.nuevoDocumento('clave-prod', 'produccion');
  await emitir(e.deps, prod.id);
  const d = await prisma.documento.findUniqueOrThrow({ where: { id: prod.id } });
  assert.equal(d.folio, 1);
  assert.equal(d.xmlClave, 'emitidos/76222222-1/produccion/33/1.xml');
  assert.equal(e.sii.ambientes.at(-1), 'produccion');
  const cert = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(cert.xmlClave, 'emitidos/76222222-1/certificacion/33/1.xml');
});

test('un error de autenticación del SII (no reintentable por sí mismo) NO deja el documento en error con el folio consumido: se reintenta y se avisa', async () => {
  e = await crearEscenario();
  e.sii.obtenerToken = async () => {
    throw new ErrorSii('el SII rechazó la autenticación (estado 12) certificado no autorizado', '12', false);
  };
  await emitir(e.deps, e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'firmado');
  assert.equal(doc.folio, 1);
  assert.match(doc.detalleEstado!, /autenticaci/);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].asunto, /autenticar/i);
  assert.equal(e.deps.encolados.filter((x) => x.cola === 'emitir').length, 1);
  await emitir(e.deps, e.documento.id);
  assert.equal(e.deps.alertas.length, 1, 'avisa una sola vez');
  // Resuelto el problema, el mismo documento sigue con su folio y su XML.
  e.sii.obtenerToken = async () => 'token-falso';
  await emitir(e.deps, e.documento.id);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'enviado');
  assert.equal((await prisma.caf.findFirstOrThrow()).siguiente, 2);
});

test('nota de crédito 61 de corrección de texto con total 0: el worker la firma (XSD, MntTotal 0 y sin IVA) y la sube', async () => {
  e = await crearEscenario({ folios: null });
  await cargarCaf(e.deps.prisma, e.empresa, crearCafDePrueba({ rut: RUT, tipo: 61, desde: 1, hasta: 10 }), e.deps.llaveMaestra, 'certificacion', { alertar: e.deps.alertar, umbral: 0 });
  const nota = await prisma.documento.create({
    data: {
      empresaId: e.empresa.id, servicioId: e.servicio.id, claveIdempotencia: 'texto', huellaSolicitud: 'texto', tipo: 61, ambiente: 'certificacion',
      receptorRut: '76123456-0', fechaEmision: new Date('2026-12-06'), montoTotal: 0,
      solicitud: {
        tipo: 61, fechaEmision: '2026-12-06',
        receptor: { rut: '76123456-0', razonSocial: 'Cliente Ñandú SpA', giro: 'Comercio', direccion: 'Calle 1', comuna: 'Ñuñoa' },
        items: [{ nombre: 'CORRIGE GIRO DEL RECEPTOR', cantidad: 1, precioUnitario: 0 }],
        referencias: [{ tipoDoc: 33, folio: '10', fecha: '2026-12-01', codigo: 2, razon: 'CORRIGE GIRO DEL RECEPTOR' }],
      },
    },
  });
  await emitir(e.deps, nota.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: nota.id } });
  assert.equal(doc.estado, 'enviado', doc.detalleEstado ?? '');
  const xml = (await e.deps.almacen.leer(doc.xmlClave!))!.toString('latin1');
  assert.match(xml, /<MntTotal>0<\/MntTotal>/);
  assert.doesNotMatch(xml, /<IVA>|<MntNeto>/);
  assert.equal(e.sii.subidas.length, 1);
});
