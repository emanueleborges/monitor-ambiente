import './env';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { StorageService } from '../src/storage/storage.service';

const s = new StorageService();
const T0 = Date.now() - 30 * 60_000;
before(() => s.onModuleInit());
after(() => s.onModuleDestroy());

const score = (ts: number, isAnomaly: boolean, value = 0.3) => ({
  deviceId: 'sala', ts, score: value, threshold: 1, isAnomaly, source: (isAnomaly ? 'model' : null) as any,
  reason: isAnomaly ? 'padrão anormal de umidade' : null, components: {},
});

test('grava leituras e calcula estatísticas', () => {
  s.touchDevice('sala', 'online', T0);
  for (let i = 0; i < 60; i++) {
    s.insertReading({ deviceId: 'sala', ts: T0 + i * 5000, temperature: 28 + (i % 10) / 10, humidity: 70, pressure: 1010, rssi: -50 });
  }
  const st = s.stats('sala', T0 - 1);
  assert.equal(st.samples, 60);
  assert.equal(st.temperature.min, 28);
  assert.equal(st.temperature.max, 28.9);
  assert.equal(st.humidity.avg, 70);
});

test('agrega a série para no máximo N pontos', () => {
  const pts = s.readings('sala', T0, T0 + 300_000, 10);
  assert.ok(pts.length <= 11 && pts.length >= 9, `pontos=${pts.length}`);
  assert.ok(pts.every((p, i) => i === 0 || p.ts > pts[i - 1].ts), 'ordenado no tempo');
});

test('incidente abre, acumula pico e fecha uma vez só', () => {
  assert.equal(s.insertScore(score(T0 + 100_000, false)), null);
  const opened = s.insertScore(score(T0 + 105_000, true, 5));
  assert.equal(opened?.change, 'opened');
  assert.equal(s.insertScore(score(T0 + 110_000, true, 9)), null, 'continua aberto, sem novo incidente');
  const closed = s.insertScore(score(T0 + 115_000, false));
  assert.equal(closed?.change, 'closed');
  assert.equal(closed?.alert.maxScore, 9);
  assert.equal(closed?.alert.endTs, T0 + 115_000);
  assert.equal(s.insertScore(score(T0 + 120_000, false)), null);
  assert.equal(s.alerts('sala', 10).length, 1);
});

test('estatísticas de um intervalo (usado pelo assistente)', () => {
  const r = s.rangeStats('sala', T0, T0 + 20_000);
  assert.equal(r.samples, 5);
});

test('lista de sensores traz a última leitura e o incidente aberto', () => {
  s.insertScore(score(Date.now(), true, 3));
  const [d] = s.devices();
  assert.equal(d.id, 'sala');
  assert.ok(d.latest);
  assert.equal(d.openAlert?.reason, 'padrão anormal de umidade');
});
