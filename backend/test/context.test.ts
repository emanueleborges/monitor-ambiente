import './env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildContext, SYSTEM_PROMPT } from '../src/assistant/context.builder';

const stats = (t: number) => ({
  samples: 100,
  temperature: { min: t - 1, max: t + 1, avg: t },
  humidity: { min: 60, max: 80, avg: 70 },
  pressure: { min: 1009, max: 1012, avg: 1010.5 },
});

test('o contexto traz leitura atual, 24 h, estado e incidentes em português', () => {
  const now = Date.UTC(2026, 11, 16, 18, 0);
  const text = buildContext({
    now,
    timeZone: 'America/Manaus',
    device: {
      id: 'sala', status: 'online', lastSeen: now - 3000, firstSeen: now - 86_400_000,
      latest: { deviceId: 'sala', ts: now, temperature: 28.44, humidity: 71, pressure: 1011.2 },
      latestScore: { deviceId: 'sala', ts: now - 2000, score: 0.5, threshold: 1, isAnomaly: false, source: null, reason: null, components: {} },
      openAlert: null,
    },
    stats24h: stats(28),
    hourly: [{ ts: now - 3_600_000, temperature: 28, humidity: 70, pressure: 1010 }, { ts: now, temperature: 29, humidity: 72, pressure: 1010 }],
    alerts: [{
      alert: { id: 1, deviceId: 'sala', startTs: now - 600_000, endTs: now - 420_000, reason: 'padrão anormal de umidade', source: 'model', maxScore: 12 },
      during: stats(29), before: stats(28),
    }],
  });
  assert.match(text, /Sensor "sala": online/);
  assert.match(text, /temperatura 28,4 °C/);
  assert.match(text, /Estado da IA: normal \(pontuação em 50% do limiar/);
  assert.match(text, /durou 3 min: padrão anormal de umidade/);
  assert.match(text, /intensidade 12x o limiar/);
  assert.match(text, /Nos 10 min antes/);
  assert.ok(text.length < 2000, `contexto curto para o modelo pequeno (${text.length} chars)`);
});

test('as regras pedem português, só os dados e respostas curtas', () => {
  assert.match(SYSTEM_PROMPT, /português do Brasil/);
  assert.match(SYSTEM_PROMPT, /SOMENTE as informações do bloco DADOS/);
  assert.match(SYSTEM_PROMPT, /no máximo 4 frases/);
});
