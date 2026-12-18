import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import mqtt, { MqttClient } from 'mqtt';
import { config } from '../config';
import { TelegramService } from '../notify/telegram.service';
import { MetricsService } from '../observability/metrics.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { OpsService } from '../ops/ops.service';
import { SecurityService } from '../security/security.service';
import { StorageService } from '../storage/storage.service';
import { isValidDeviceId, parseScore, parseTelemetry } from './payload';

/**
 * Assina os tópicos MQTT, valida, grava no SQLite e repassa em tempo real ao painel.
 *
 *   envmon/<id>/telemetry   leituras do ESP32-C3 (assinadas com HMAC no modo seguro)
 *   envmon/<id>/status      online/offline (Last Will)
 *   envmon/_ids/event       detecções do IDS (tráfego MQTT fora do normal)
 *
 * Publica:
 *   envmon/<id>/verified    leitura aceita (assinatura e contador conferidos), consumida pela IA
 *   envmon/_security/rejected  aviso de leitura descartada (o IDS conta essas tentativas)
 *   envmon/<id>/anomaly     pontuação do modelo de IA (serviço de inferência no Pi)
 *   envmon/_inference/status  informações do modelo carregado
 */
@Injectable()
export class MqttIngestService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(MqttIngestService.name);
  private client: MqttClient;
  connected = false;

  constructor(
    private readonly storage: StorageService,
    private readonly realtime: RealtimeGateway,
    private readonly metrics: MetricsService,
    private readonly telegram: TelegramService,
    private readonly security: SecurityService,
    private readonly ops: OpsService,
  ) {}

  onModuleInit() {
    this.client = mqtt.connect(config.mqttUrl, {
      clientId: `envmon-backend-${process.pid}`,
      reconnectPeriod: 3000,
      ...(config.mqttPassword ? { username: config.mqttUsername || 'backend', password: config.mqttPassword } : {}),
    });
    this.client.on('connect', () => {
      this.connected = true;
      this.metrics.mqttConnected.set(1);
      this.log.log(`conectado ao broker ${config.mqttUrl.replace(/\/\/.*@/, '//***@')}`);
      this.client.subscribe(['envmon/+/telemetry', 'envmon/+/status', 'envmon/+/anomaly', 'envmon/_inference/status', 'envmon/_ids/event', 'envmon/_ids/status', 'envmon/_sentinel/event', 'envmon/_sentinel/status']);
    });
    this.client.on('close', () => {
      if (this.connected) this.log.warn('conexão MQTT perdida, reconectando...');
      this.connected = false;
      this.metrics.mqttConnected.set(0);
    });
    this.client.on('error', (e) => this.log.error(`MQTT: ${e.message}`));
    this.client.on('message', (topic, payload) => this.handle(topic, payload));
  }

  async onModuleDestroy() {
    await this.client?.endAsync();
  }

  /** Publica (sem esperar) se estiver conectado. */
  private publish(topic: string, payload: string) {
    if (this.connected) this.client.publish(topic, payload, { qos: 0 });
  }

  handle(topic: string, payload: Buffer) {
    const [, deviceId, kind] = topic.split('/');
    const now = Date.now();
    const metricKind = deviceId === '_inference' ? 'inference' : kind ?? 'unknown';
    this.metrics.mqttMessages.inc({ kind: metricKind });
    try {
      if (deviceId === '_inference' && kind === 'status') {
        this.realtime.inferenceStatus = JSON.parse(payload.toString());
        this.realtime.emit('inference', this.realtime.inferenceStatus);
        return;
      }
      if (deviceId === '_sentinel') {
        if (kind === 'status') this.ops.onStatus(JSON.parse(payload.toString()));
        else if (kind === 'event') this.ops.onEvent(JSON.parse(payload.toString()), now);
        return;
      }
      if (deviceId === '_ids' && kind === 'status') {
        this.realtime.idsStatus = JSON.parse(payload.toString());
        this.realtime.emit('ids', this.realtime.idsStatus);
        return;
      }
      if (deviceId === '_ids' && kind === 'event') {
        this.security.recordIds(JSON.parse(payload.toString()), now);
        return;
      }
      // Nomes começando com "_" são reservados para os serviços internos.
      if (!isValidDeviceId(deviceId) || deviceId.startsWith('_')) return;

      if (kind === 'telemetry') {
        const decision = this.security.check(deviceId, payload, now);
        if (!decision.accept) {
          if (decision.reason === 'malformed') {
            this.metrics.mqttInvalid.inc({ kind });
            return this.log.warn(`telemetria inválida de ${deviceId}`);
          }
          this.publish('envmon/_security/rejected', JSON.stringify({ deviceId, reason: decision.reason, ts: now }));
          return;
        }
        const reading = parseTelemetry(deviceId, decision.body, now);
        if (!reading) {
          this.metrics.mqttInvalid.inc({ kind });
          return this.log.warn(`telemetria inválida de ${deviceId}`);
        }
        this.metrics.deviceLastSeen.set({ device: deviceId }, now / 1000);
        this.metrics.readingValue.set({ device: deviceId, metric: 'temperature' }, reading.temperature);
        this.metrics.readingValue.set({ device: deviceId, metric: 'humidity' }, reading.humidity);
        this.metrics.readingValue.set({ device: deviceId, metric: 'pressure' }, reading.pressure);
        this.storage.touchDevice(deviceId, 'online', now);
        this.storage.insertReading(reading);
        if (reading.edge) {
          this.storage.latestEdge.set(deviceId, reading.edge);
          this.metrics.edgeScore.set({ device: deviceId }, reading.edge.score);
        }
        this.realtime.emit('reading', reading);
        // A IA só enxerga leituras que passaram pela verificação.
        this.publish(`envmon/${deviceId}/verified`, JSON.stringify({ ...decision.body, deviceId, verified: decision.verified }));
      } else if (kind === 'status') {
        const status = payload.toString().trim() === 'online' ? 'online' : 'offline';
        this.storage.touchDevice(deviceId, status, status === 'online' ? now : null);
        this.realtime.emit('device', { id: deviceId, status, ts: now });
      } else if (kind === 'anomaly') {
        const score = parseScore(deviceId, JSON.parse(payload.toString()), now);
        if (!score) {
          this.metrics.mqttInvalid.inc({ kind });
          return;
        }
        if (score.score != null) this.metrics.anomalyScore.set({ device: deviceId }, score.score);
        const change = this.storage.insertScore(score);
        this.realtime.emit('score', score);
        if (change) {
          this.realtime.emit('alert', { ...change.alert, change: change.change });
          this.telegram.onAlertChange(change.alert, change.change);
          if (change.change === 'opened') {
            this.metrics.alertsOpened.inc({ device: deviceId, source: score.source ?? 'model' });
            this.log.warn(`[${deviceId}] alerta: ${score.reason}`);
          }
        }
      }
    } catch (e) {
      this.metrics.mqttInvalid.inc({ kind: metricKind });
      this.log.warn(`mensagem ignorada em ${topic}: ${(e as Error).message}`);
    }
  }
}
