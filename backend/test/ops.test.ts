import './env';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { MqttIngestService } from '../src/ingest/mqtt-ingest.service';
import { TelegramService } from '../src/notify/telegram.service';
import { MetricsService } from '../src/observability/metrics.service';
import { OpsService } from '../src/ops/ops.service';
import { StorageService } from '../src/storage/storage.service';

const storage = new StorageService();
before(() => storage.onModuleInit());
after(() => storage.onModuleDestroy());

function setup() {
  const metrics = new MetricsService();
  const realtime: any = { emitted: [] as string[], emit(e: string) { this.emitted.push(e); }, sentinelStatus: null };
  const sent: any[] = [];
  const telegram = { notifyOps: async (e: any) => { sent.push(e); return true; } } as any;
  const ops = new OpsService(storage, metrics, telegram, realtime);
  return { metrics, realtime, sent, ops };
}

test('sentinela: alerta válido é gravado, vai ao painel e ao Telegram', () => {
  const { ops, realtime, sent } = setup();
  const ev = ops.onEvent({
    kind: 'anomaly', title: 'Sistema fora do padrão aprendido',
    detail: { score: 0.71, top: [{ text: 'Latência da API (p95) 900ms (normal 4–15ms)', '<x>': 1 }], hint: 'x'.repeat(500) },
  });
  assert.equal(ev?.kind, 'anomaly');
  assert.deepEqual((ev?.detail as any).top, [{ text: 'Latência da API (p95) 900ms (normal 4–15ms)' }]);
  assert.equal(((ev?.detail as any).hint as string).length, 200);
  assert.deepEqual(realtime.emitted, ['ops']);
  assert.equal(sent.length, 1);
  assert.equal(storage.opsEvents(0, 10)[0].title, 'Sistema fora do padrão aprendido');
});

test('sentinela: tipo desconhecido ou sem título é ignorado', () => {
  const { ops } = setup();
  assert.equal(ops.onEvent({ kind: 'rm -rf', title: 'x' }), null);
  assert.equal(ops.onEvent({ kind: 'anomaly' }), null);
  assert.equal(ops.onEvent('lixo'), null);
});

test('ingestão roteia os tópicos da sentinela e o /sistema mostra as métricas', async () => {
  const { ops, realtime, metrics } = setup();
  const ingest = new MqttIngestService(storage, realtime, metrics, { onAlertChange() {} } as any, {} as any, ops);
  ingest.handle('envmon/_sentinel/status', Buffer.from(JSON.stringify({
    online: true, state: 'active', prometheus: true,
    metrics: [
      { metric: 'temp_c', label: 'Temperatura do Pi', unit: '°C', value: 58.2, normal: [52, 61], state: 'ok' },
      { metric: 'api_p95_ms', label: 'Latência da API (p95)', unit: 'ms', value: 912, normal: [4, 15], state: 'critical' },
      { metric: 'loop_lag_ms', label: 'x', unit: 'ms', value: null, state: 'unknown' },
    ],
  })));
  assert.equal(realtime.sentinelStatus.state, 'active');
  ingest.handle('envmon/_sentinel/event', Buffer.from(JSON.stringify({ kind: 'pi_power', title: 'Raspberry Pi limitado agora: subtensão' })));
  assert.equal(storage.opsEvents(0, 1)[0].kind, 'pi_power');

  const tg = new TelegramService(storage, {} as any, metrics, realtime);
  const text = (tg as any).systemText() as string;
  assert.match(text, /Sistema normal/);
  assert.match(text, /🔴 Latência da API \(p95\): <b>912ms<\/b> \(normal 4,0–15,0\)/);
  assert.match(text, /🟢 Temperatura do Pi: <b>58,2°C|🟢 Temperatura do Pi: <b>58\.2°C/);
  assert.doesNotMatch(text, /: <b>nullms/);
  assert.match(text, /subtensão/);
});
