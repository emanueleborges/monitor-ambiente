import './env';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config';
import { esc, TelegramService } from '../src/notify/telegram.service';
import { MetricsService } from '../src/observability/metrics.service';

type Sent = { method: string; body: any };
let sent: Sent[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  sent = [];
  Object.assign(config, { telegramBotToken: '1:test', telegramChatId: '42', telegramExplain: false, telegramCooldownMs: 600_000, dashboardUrl: '' });
  let id = 100;
  globalThis.fetch = (async (url: string, init: any) => {
    const method = String(url).split('/').pop()!;
    sent.push({ method, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: { message_id: ++id } }), { status: 200 });
  }) as any;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Object.assign(config, { telegramBotToken: '', telegramChatId: '' });
});

const storage = {
  devices: () => [{ id: 'sala', status: 'online', latest: { temperature: 28.4, humidity: 71, pressure: 1011.2 }, openAlert: null }],
  alerts: () => [],
} as any;
const assistant = { enabled: false } as any;
const alert = (id: number, extra: object = {}) => ({ id, deviceId: 'sala', startTs: Date.now(), endTs: null, reason: 'padrão <anormal>', source: 'model', maxScore: 3, ...extra });
const flush = () => new Promise((r) => setTimeout(r, 20));

test('escapa HTML para o Telegram', () => {
  assert.equal(esc('<b>a & b</b>'), '&lt;b&gt;a &amp; b&lt;/b&gt;');
});

test('incidente: avisa ao abrir e responde na mesma conversa ao fechar', async () => {
  const t = new TelegramService(storage, assistant, new MetricsService(), null as any);
  t.onAlertChange(alert(1) as any, 'opened');
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.chat_id, '42');
  assert.match(sent[0].body.text, /Anomalia em sala/);
  assert.match(sent[0].body.text, /padrão &lt;anormal&gt;/, 'texto do motivo escapado');
  assert.match(sent[0].body.text, /28,4 °C/);

  t.onAlertChange(alert(1, { endTs: Date.now() + 120_000 }) as any, 'closed');
  await flush();
  assert.equal(sent.length, 2);
  assert.match(sent[1].body.text, /voltou ao normal depois de 2 min/);
  assert.equal(sent[1].body.reply_parameters.message_id, 101, 'resposta à mensagem de abertura');
});

test('anti-spam: segura o segundo aviso do mesmo sensor e não avisa o fim dele', async () => {
  const m = new MetricsService();
  const t = new TelegramService(storage, assistant, m, null as any);
  t.onAlertChange(alert(1) as any, 'opened');
  t.onAlertChange(alert(2) as any, 'opened');
  await flush();
  t.onAlertChange(alert(2, { endTs: Date.now() }) as any, 'closed');
  await flush();
  assert.equal(sent.length, 1);
  assert.match(await m.registry.metrics(), /envmon_telegram_messages_total\{kind="incident_opened",result="suppressed"\} 1/);
});

test('alertas do Alertmanager viram mensagens de disparo e de resolução', async () => {
  const t = new TelegramService(storage, assistant, new MetricsService(), null as any);
  const r = await t.onAlertmanager({
    alerts: [
      { status: 'firing', labels: { alertname: 'SensorSilencioso', severity: 'critical' }, annotations: { summary: 'Sensor sala calado' }, startsAt: new Date().toISOString() },
      { status: 'resolved', labels: { alertname: 'ApiLenta' }, annotations: { summary: 'p95 alto' } },
    ],
  });
  assert.deepEqual(r, { received: 2 });
  assert.match(sent[0].body.text, /🔥 <b>Alerta: SensorSilencioso<\/b>/);
  assert.match(sent[1].body.text, /✅ <b>Resolvido: ApiLenta<\/b>/);
});

test('desligado sem token: não chama a API', async () => {
  Object.assign(config, { telegramBotToken: '' });
  const t = new TelegramService(storage, assistant, new MetricsService(), null as any);
  t.onAlertChange(alert(1) as any, 'opened');
  await flush();
  assert.equal(sent.length, 0);
});

test('segurança: um aviso por tipo e sensor no intervalo, com a contagem dos repetidos', async () => {
  const t = new TelegramService(storage, assistant, new MetricsService(), null as any);
  const ev = (ts: number, extra: object = {}) => ({
    id: ts, ts, source: 'signature' as const, kind: 'bad_signature', deviceId: 'sala', action: 'rejected' as const, detail: null, ...extra,
  });
  const T = Date.now();
  assert.equal(await t.notifySecurity(ev(T)), true);
  assert.equal(await t.notifySecurity(ev(T + 1000)), false);
  assert.equal(await t.notifySecurity(ev(T + 2000)), false);
  assert.equal(await t.notifySecurity({ ...ev(T + 3000), kind: 'replay' }), true); // outro tipo: avisa
  assert.equal(await t.notifySecurity(ev(T + 700_000)), true);
  const texts = sent.filter((s) => s.method === 'sendMessage').map((s) => s.body.text as string);
  assert.match(texts[0], /assinatura inválida.*sala/s);
  assert.match(texts[0], /descartada/);
  assert.match(texts[2], /\+2 eventos iguais/);
  const ids = await t.notifySecurity({ ...ev(T), source: 'ids', kind: 'brute_force', deviceId: null, action: 'detected', detail: { ip: '10.0.0.<9>', count: 7 } } as any);
  assert.equal(ids, true);
  assert.match(sent.at(-1)!.body.text, /IP 10\.0\.0\.&lt;9&gt; · 7 no último minuto/);
});
