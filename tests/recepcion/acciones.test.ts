import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limiteLocal } from '../../src/recepcion/acciones';

// El corte local del plazo es el fin del día calendario (America/Santiago) en que cae el plazo exacto de 8×24 h.
test('verano (UTC-3): el corte es la medianoche de Chile, 03:00Z del día siguiente', () => {
  assert.equal(limiteLocal(new Date('2026-12-09T15:00:00Z')).toISOString(), '2026-12-10T03:00:00.000Z');
  // Un plazo a las 23:30 de Chile sigue en el mismo día; a las 00:30 ya es el siguiente.
  assert.equal(limiteLocal(new Date('2026-12-10T02:30:00Z')).toISOString(), '2026-12-10T03:00:00.000Z');
  assert.equal(limiteLocal(new Date('2026-12-10T03:30:00Z')).toISOString(), '2026-12-11T03:00:00.000Z');
});

test('invierno (UTC-4): el corte es 04:00Z', () => {
  assert.equal(limiteLocal(new Date('2026-07-10T15:00:00Z')).toISOString(), '2026-07-11T04:00:00.000Z');
});

test('cambio de hora de otoño (4-abr-2026, retroceden a UTC-4): la medianoche del 5-abr es 04:00Z', () => {
  assert.equal(limiteLocal(new Date('2026-04-04T17:00:00Z')).toISOString(), '2026-04-05T04:00:00.000Z');
});

test('cambio de hora de primavera (5-sep-2026, adelantan a UTC-3): la medianoche que no existe se corre a la 01:00', () => {
  assert.equal(limiteLocal(new Date('2026-09-05T15:00:00Z')).toISOString(), '2026-09-06T04:00:00.000Z');
});
