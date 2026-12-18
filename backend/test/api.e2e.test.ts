import './env';
import 'reflect-metadata';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { StorageService } from '../src/storage/storage.service';

let app: INestApplication;
let base = '';

before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const s = app.get(StorageService);
  s.touchDevice('sala', 'online', Date.now());
  s.insertReading({ deviceId: 'sala', ts: Date.now(), temperature: 28, humidity: 70, pressure: 1010 });
});
after(async () => {
  await app.close();
});

test('GET /api/health responde mesmo sem broker MQTT', async () => {
  const r = await fetch(`${base}/api/health`);
  assert.equal(r.status, 200);
  const b = (await r.json()) as any;
  assert.equal(b.ok, true);
  assert.equal(b.mqtt, false);
  assert.equal(b.counts.readings, 1);
});

test('GET /api/devices lista o sensor com a última leitura', async () => {
  const [d] = (await (await fetch(`${base}/api/devices`)).json()) as any[];
  assert.equal(d.id, 'sala');
  assert.equal(d.latest.temperature, 28);
});

test('validação: deviceId obrigatório e período coerente', async () => {
  assert.equal((await fetch(`${base}/api/readings`)).status, 400);
  assert.equal((await fetch(`${base}/api/readings?deviceId=sala%20x`)).status, 400);
  assert.equal((await fetch(`${base}/api/readings?deviceId=sala&from=10&to=5`)).status, 400);
  assert.equal((await fetch(`${base}/api/readings?deviceId=sala`)).status, 200);
});

test('X-Request-Id: devolve o recebido e gera um quando falta', async () => {
  const mine = 'teste-1234567890';
  assert.equal((await fetch(`${base}/api/health`, { headers: { 'X-Request-Id': mine } })).headers.get('x-request-id'), mine);
  const gen = (await fetch(`${base}/api/health`)).headers.get('x-request-id');
  assert.match(gen ?? '', /^[0-9a-f-]{36}$/);
  const evil = (await fetch(`${base}/api/health`, { headers: { 'X-Request-Id': 'x<script>' } })).headers.get('x-request-id');
  assert.notEqual(evil, 'x<script>', 'id malicioso é trocado');
});

test('métricas da camada 7 por rota e status', async () => {
  await fetch(`${base}/api/readings`); // um 400
  const text = await (await fetch(`${base}/api/metrics`)).text();
  assert.match(text, /envmon_http_requests_total\{method="GET",route="\/api\/health",status="200"\}/);
  assert.match(text, /envmon_http_requests_total\{method="GET",route="\/api\/readings",status="400"\}/);
  assert.match(text, /envmon_http_request_duration_seconds_bucket/);
});

test('CSV de exportação para o retreino', async () => {
  const r = await fetch(`${base}/api/readings/export.csv?deviceId=sala`);
  assert.equal(r.status, 200);
  const lines = (await r.text()).trim().split('\n');
  assert.equal(lines[0], 'ts,temperature,humidity,pressure');
  assert.equal(lines.length, 2);
});

test('assistente desligado: status e resposta de erro em SSE', async () => {
  const st = (await (await fetch(`${base}/api/assistant/status`)).json()) as any;
  assert.equal(st.enabled, false);
  const r = await fetch(`${base}/api/assistant/ask?deviceId=sala&q=oi`);
  assert.match(r.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.match(await r.text(), /event: error/);
  assert.equal((await fetch(`${base}/api/assistant/ask?deviceId=sala&q=`)).status, 400);
});

test('webhook do Alertmanager aceita o formato v4', async () => {
  const r = await fetch(`${base}/api/internal/alertmanager`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: '4', alerts: [{ status: 'firing', labels: { alertname: 'X' }, annotations: {} }] }),
  });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { received: 1 });
});

test('GET /api/security mostra o modo e os eventos', async () => {
  const r = await fetch(`${base}/api/security?hours=2`);
  assert.equal(r.status, 200);
  const b = (await r.json()) as any;
  assert.equal(b.mode, 'off');
  assert.equal(b.hours, 2);
  assert.ok(Array.isArray(b.events) && Array.isArray(b.summary));
});
