import './env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidDeviceId, parseScore, parseTelemetry } from '../src/ingest/payload';

test('aceita ids de sensor simples e recusa o resto', () => {
  for (const ok of ['sala', 'quarto_2', 'lab-01']) assert.equal(isValidDeviceId(ok), true, ok);
  for (const bad of ['', 'a b', '../etc', 'x'.repeat(33), 'sala;drop']) assert.equal(isValidDeviceId(bad), false, bad);
});

test('telemetria válida vira leitura com a hora do servidor', () => {
  const r = parseTelemetry('sala', { temperature: 28.4, humidity: 70.1, pressure: 1011.2, rssi: -60 }, 1234);
  assert.deepEqual(r, { deviceId: 'sala', ts: 1234, temperature: 28.4, humidity: 70.1, pressure: 1011.2, rssi: -60 });
});

test('telemetria malformada é recusada', () => {
  assert.equal(parseTelemetry('sala', null, 1), null);
  assert.equal(parseTelemetry('sala', 'texto', 1), null);
  assert.equal(parseTelemetry('sala', { temperature: '28', humidity: 70, pressure: 1011 }, 1), null);
  assert.equal(parseTelemetry('sala', { temperature: NaN, humidity: 70, pressure: 1011 }, 1), null);
  assert.equal(parseTelemetry('sala', { temperature: 28, humidity: 70 }, 1), null);
});

test('pontuação da IA: valida, limita o texto e descarta componentes inválidos', () => {
  const s = parseScore('sala', {
    score: 2.5, threshold: 1.1, isAnomaly: true, source: 'model', reason: 'x'.repeat(500),
    components: { temperature: 2, humidity: 'alto' },
  }, 10)!;
  assert.equal(s.isAnomaly, true);
  assert.equal(s.source, 'model');
  assert.equal(s.reason!.length, 200);
  assert.deepEqual(s.components, { temperature: 2 });
  assert.equal(parseScore('sala', { score: 1, isAnomaly: true }, 1), null, 'sem limiar');
  assert.equal(parseScore('sala', { score: 1, threshold: 1, isAnomaly: 'sim' }, 1), null, 'isAnomaly não booleano');
  assert.equal(parseScore('sala', { threshold: 1, isAnomaly: false, source: 'hacker' }, 1)!.source, null);
});
