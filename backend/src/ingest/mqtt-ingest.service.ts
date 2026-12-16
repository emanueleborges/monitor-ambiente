import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import mqtt, { MqttClient } from 'mqtt';
import { config } from '../config';
import { TelegramService } from '../notify/telegram.service';
import { MetricsService } from '../observability/metrics.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { StorageService } from '../storage/storage.service';
import { isValidDeviceId, parseScore, parseTelemetry } from './payload';

/**
 * Assina os tópicos MQTT, valida, grava no SQLite e repassa em tempo real ao painel.
 *
 *   envmon/<id>/telemetry   leituras do ESP32-C3
 *   envmon/<id>/status      online/offline (Last Will)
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
  ) {}

  onModuleInit() {
    this.client = mqtt.connect(config.mqttUrl, {
      clientId: `envmon-backend-${process.pid}`,
      reconnectPeriod: 3000,
    });
    this.client.on('connect', () => {
      this.connected = true;
      this.metrics.mqttConnected.set(1);
      this.log.log(`conectado ao broker ${config.mqttUrl.replace(/\/\/.*@/, '//***@')}`);
      this.client.subscribe(['envmon/+/telemetry', 'envmon/+/status', 'envmon/+/anomaly', 'envmon/_inference/status']);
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

  private handle(topic: string, payload: Buffer) {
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
      if (!isValidDeviceId(deviceId)) return;

      if (kind === 'telemetry') {
        const reading = parseTelemetry(deviceId, JSON.parse(payload.toString()), now);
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
        this.realtime.emit('reading', reading);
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
