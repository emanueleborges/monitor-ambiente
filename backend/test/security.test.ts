import './env';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config';
import { MqttIngestService } from '../src/ingest/mqtt-ingest.service';
import { MetricsService } from '../src/observability/metrics.service';
import { SecurityService } from '../src/security/security.service';
import { isNewer, signPayload, verifyMessage } from '../src/security/signature';
import { StorageService } from '../src/storage/storage.service';

const KEY_HEX = 'ab'.repeat(32);
const KEY = Buffer.from(KEY_HEX, 'hex');
const reading = (boot: number, seq: number, extra: object = {}) => ({
  deviceId: 'sala', boot, seq, temperature: 25.1, humidity: 60, pressure: 1010, ...extra,
});
const msg = (boot: number, seq: number, key = KEY, extra: object = {}) => Buffer.from(signPayload(key, reading(boot, seq, extra)));

// ---------- funções puras ----------

test('assinatura gerada pelo firmware (mbedtls no ESP32) confere no backend', () => {
  // Vetor produzido pelo mesmo código C do firmware (hmacHex + snprintf), compilado com mbedtls.
  const fromFirmware =
    '{"deviceId":"sala","boot":3,"seq":7,"temperature":25.1,"sig":"f60d5033fed7f7f7c1c18b5deeb77869119f0e8a27cd88ccfd41ac68c9e0e4e8"}';
  const r = verifyMessage('sala', Buffer.from(fromFirmware), KEY, null);
  assert.equal(r.ok, true);
});

test('detecta conteúdo alterado, chave errada, sem assinatura e sensor trocado', () => {
  const good = signPayload(KEY, reading(1, 1));
  const tampered = Buffer.from(good.replace('"temperature":25.1', '"temperature":99.9'));
  assert.deepEqual(pick(verifyMessage('sala', tampered, KEY, null)), 'bad_signature');
  assert.deepEqual(pick(verifyMessage('sala', msg(1, 1, Buffer.alloc(32, 1)), KEY, null)), 'bad_signature');
  assert.deepEqual(pick(verifyMessage('sala', Buffer.from(JSON.stringify(reading(1, 1))), KEY, null)), 'missing_signature');
  assert.deepEqual(pick(verifyMessage('quarto', msg(1, 1), KEY, null)), 'device_mismatch');
  assert.deepEqual(pick(verifyMessage('sala', msg(1, 1), null, null)), 'unknown_device');
  assert.deepEqual(pick(verifyMessage('sala', Buffer.from('não é json'), KEY, null)), 'malformed');
  // assinatura válida mas sem contador: não dá para proteger contra repetição
  const noCounter = Buffer.from(signPayload(KEY, { deviceId: 'sala', temperature: 1, humidity: 1, pressure: 1 }));
  assert.deepEqual(pick(verifyMessage('sala', noCounter, KEY, null)), 'malformed');
});

test('contador (boot, seq) só pode crescer', () => {
  assert.equal(isNewer({ boot: 1, seq: 5 }, { boot: 1, seq: 4 }), true);
  assert.equal(isNewer({ boot: 1, seq: 4 }, { boot: 1, seq: 4 }), false);
  assert.equal(isNewer({ boot: 2, seq: 0 }, { boot: 1, seq: 900 }), true); // religou: seq volta a 0
  assert.equal(isNewer({ boot: 1, seq: 999 }, { boot: 2, seq: 0 }), false);
  assert.equal(pick(verifyMessage('sala', msg(1, 4), KEY, { boot: 1, seq: 4 })), 'replay');
});

function pick(r: ReturnType<typeof verifyMessage>) {
  return r.ok ? 'ok' : r.reason;
}

// ---------- serviço com SQLite e arquivo de chaves ----------

const dir = mkdtempSync(join(tmpdir(), 'envmon-sec-'));
const keysFile = join(dir, 'device-keys.json');
const storage = new StorageService();
const events: any[] = [];
const telegram = { notifySecurity: async (e: any) => { events.push(e); return true; } } as any;
const realtime = { emit: () => {} } as any;
let metrics: MetricsService;

before(() => {
  storage.onModuleInit();
  writeFileSync(keysFile, JSON.stringify({ sala: KEY_HEX }));
  config.deviceKeysFile = keysFile;
});
after(() => storage.onModuleDestroy());
beforeEach(() => {
  events.length = 0;
  metrics = new MetricsService();
});

function service(mode: 'off' | 'monitor' | 'enforce') {
  config.signatureMode = mode;
  return new SecurityService(storage, metrics, telegram, realtime);
}

test('enforce: aceita só assinada e nova; descarta replay e forjada', () => {
  const s = service('enforce');
  const ok = s.check('sala', msg(10, 1));
  assert.equal(ok.accept, true);
  assert.equal(ok.accept && 'sig' in ok.body, false, 'a assinatura não segue adiante');
  assert.equal(s.check('sala', msg(10, 2)).accept, true);

  const replay = s.check('sala', msg(10, 1));
  assert.deepEqual(replay, { accept: false, reason: 'replay' });
  assert.deepEqual(s.check('sala', Buffer.from(JSON.stringify(reading(10, 3)))), { accept: false, reason: 'missing_signature' });
  assert.deepEqual(s.check('intruso', Buffer.from(JSON.stringify({ ...reading(1, 1), deviceId: 'intruso' }))), {
    accept: false, reason: 'unknown_device',
  });
  assert.deepEqual(events.map((e) => [e.kind, e.action]), [
    ['replay', 'rejected'], ['missing_signature', 'rejected'], ['unknown_device', 'rejected'],
  ]);
  assert.equal(storage.securitySummary(0).find((r) => r.kind === 'replay')?.count, 1);
});

test('o contador sobrevive a reinício do backend e recomeça se a chave mudar', () => {
  assert.equal(service('enforce').check('sala', msg(10, 2)).accept, false, 'mesmo contador depois de "reiniciar"');
  const NEW = 'cd'.repeat(32);
  writeFileSync(keysFile, JSON.stringify({ sala: NEW }));
  const s = service('enforce');
  assert.equal(s.check('sala', msg(1, 1, Buffer.from(NEW, 'hex'))).accept, true, 'sensor recadastrado começa do zero');
  assert.equal(s.check('sala', msg(20, 1)).accept, false, 'chave antiga deixa de valer');
  writeFileSync(keysFile, JSON.stringify({ sala: KEY_HEX }));
});

test('monitor: aceita tudo, mas registra o que seria descartado', () => {
  const s = service('monitor');
  const r = s.check('sala', Buffer.from(JSON.stringify(reading(1, 1))));
  assert.equal(r.accept, true);
  assert.equal(r.accept && r.verified, false);
  assert.deepEqual(events.map((e) => [e.kind, e.action]), [['missing_signature', 'allowed']]);
});

test('off: não verifica nada nem gera eventos', () => {
  const s = service('off');
  assert.equal(s.check('sala', Buffer.from(JSON.stringify(reading(1, 1)))).accept, true);
  assert.equal(s.check('sala', Buffer.from('lixo')).accept, false);
  assert.equal(events.length, 0);
});

test('evento do IDS: valida campos e descarta o que não conhece', () => {
  const s = service('enforce');
  const ev = s.recordIds({ kind: 'brute_force', detail: { ip: '192.168.1.50', count: 9, '<script>': 1, top: ['a', 2] } });
  assert.equal(ev?.kind, 'brute_force');
  assert.deepEqual(ev?.detail, { ip: '192.168.1.50', count: 9, top: ['a'] });
  assert.equal(s.recordIds({ kind: 'DROP TABLE' }), null);
  assert.equal(s.recordIds('x'), null);
});

test('ingestão: só a leitura verificada vai para o banco e para a IA (envmon/<id>/verified)', () => {
  const s = service('enforce');
  const published: [string, string][] = [];
  const emitted: string[] = [];
  const ingest = new MqttIngestService(storage, { emit: (e: string) => emitted.push(e) } as any, metrics, { onAlertChange() {} } as any, s, {} as any);
  (ingest as any).client = { publish: (t: string, p: string) => published.push([t, p]) };
  ingest.connected = true;
  const before = storage.counts().readings;

  ingest.handle('envmon/sala/telemetry', msg(30, 1));
  ingest.handle('envmon/sala/telemetry', msg(30, 1)); // repetida
  ingest.handle('envmon/sala/telemetry', Buffer.from(JSON.stringify(reading(30, 2)))); // sem assinatura
  ingest.handle('envmon/_ids/telemetry', msg(30, 3)); // nome reservado

  assert.equal(storage.counts().readings, before + 1);
  assert.deepEqual(published.map(([t]) => t), ['envmon/sala/verified', 'envmon/_security/rejected', 'envmon/_security/rejected']);
  const verified = JSON.parse(published[0][1]);
  assert.equal(verified.verified, true);
  assert.equal(verified.sig, undefined);
  assert.equal(JSON.parse(published[1][1]).reason, 'replay');
});
