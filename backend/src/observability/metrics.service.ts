import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

/**
 * Métricas da camada 7 (aplicação) no formato Prometheus.
 * Lidas pelo Prometheus em http://backend:3000/api/metrics (só dentro da rede do Docker).
 */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  // ---- HTTP (API REST) ----
  readonly httpRequests = new Counter({
    name: 'envmon_http_requests_total',
    help: 'Requisições HTTP por método, rota e status',
    labelNames: ['method', 'route', 'status'] as const,
    registers: [this.registry],
  });
  readonly httpDuration = new Histogram({
    name: 'envmon_http_request_duration_seconds',
    help: 'Latência das requisições HTTP',
    labelNames: ['method', 'route'] as const,
    buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [this.registry],
  });

  // ---- WebSocket (painel ao vivo) ----
  readonly wsClients = new Gauge({
    name: 'envmon_ws_clients',
    help: 'Painéis conectados via Socket.IO',
    registers: [this.registry],
  });

  // ---- MQTT (ingestão dos sensores) ----
  readonly mqttConnected = new Gauge({
    name: 'envmon_mqtt_connected',
    help: '1 se o backend está conectado ao broker MQTT',
    registers: [this.registry],
  });
  readonly mqttMessages = new Counter({
    name: 'envmon_mqtt_messages_total',
    help: 'Mensagens MQTT recebidas por tipo',
    labelNames: ['kind'] as const,
    registers: [this.registry],
  });
  readonly mqttInvalid = new Counter({
    name: 'envmon_mqtt_invalid_messages_total',
    help: 'Mensagens MQTT rejeitadas na validação (payload malformado ou fora do formato)',
    labelNames: ['kind'] as const,
    registers: [this.registry],
  });

  // ---- Segurança (assinatura das mensagens e IDS) ----
  readonly securityVerified = new Counter({
    name: 'envmon_security_verified_total',
    help: 'Leituras com assinatura HMAC válida e contador novo',
    labelNames: ['device'] as const,
    registers: [this.registry],
  });
  readonly securityRejected = new Counter({
    name: 'envmon_security_rejected_total',
    help: 'Leituras que falharam na verificação, por motivo e ação (rejected = descartada, allowed = modo monitor)',
    labelNames: ['device', 'reason', 'action'] as const,
    registers: [this.registry],
  });
  readonly securityMode = new Gauge({
    name: 'envmon_security_signature_mode',
    help: 'Modo da verificação de assinatura: 0 off, 1 monitor, 2 enforce',
    registers: [this.registry],
  });
  readonly securityKeys = new Gauge({
    name: 'envmon_security_device_keys',
    help: 'Sensores com chave de assinatura cadastrada',
    registers: [this.registry],
  });
  readonly idsEvents = new Counter({
    name: 'envmon_ids_events_received_total',
    help: 'Detecções do IDS recebidas pelo backend, por tipo',
    labelNames: ['kind'] as const,
    registers: [this.registry],
  });

  readonly edgeScore = new Gauge({
    name: 'envmon_edge_score',
    help: 'IA no próprio sensor (TinyML no ESP32): erro de reconstrução / limiar (>= 1 = acima)',
    labelNames: ['device'] as const,
    registers: [this.registry],
  });

  readonly opsEvents = new Counter({
    name: 'envmon_ops_events_received_total',
    help: 'Alertas da sentinela (saúde do sistema) recebidos pelo backend, por tipo',
    labelNames: ['kind'] as const,
    registers: [this.registry],
  });

  // ---- Domínio: sensores e incidentes ----
  readonly deviceLastSeen = new Gauge({
    name: 'envmon_device_last_seen_timestamp_seconds',
    help: 'Momento da última leitura de cada sensor (epoch em segundos)',
    labelNames: ['device'] as const,
    registers: [this.registry],
  });
  readonly readingValue = new Gauge({
    name: 'envmon_reading_value',
    help: 'Última leitura de cada sensor',
    labelNames: ['device', 'metric'] as const,
    registers: [this.registry],
  });
  readonly anomalyScore = new Gauge({
    name: 'envmon_anomaly_score',
    help: 'Última pontuação de anomalia recebida da IA',
    labelNames: ['device'] as const,
    registers: [this.registry],
  });
  readonly alertsOpened = new Counter({
    name: 'envmon_alerts_opened_total',
    help: 'Incidentes abertos pela IA ou pelas regras de sensor',
    labelNames: ['device', 'source'] as const,
    registers: [this.registry],
  });

  // ---- Assistente (modelo de linguagem local) ----
  readonly assistantRequests = new Counter({
    name: 'envmon_assistant_requests_total',
    help: 'Perguntas ao assistente por resultado (ok, busy, error, cancelled, disabled, bad_request)',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });
  readonly assistantDuration = new Histogram({
    name: 'envmon_assistant_duration_seconds',
    help: 'Tempo total de cada resposta do assistente',
    labelNames: ['outcome'] as const,
    buckets: [0.5, 1, 2, 5, 10, 20, 40, 60, 120],
    registers: [this.registry],
  });
  readonly assistantFirstToken = new Histogram({
    name: 'envmon_assistant_first_token_seconds',
    help: 'Tempo até a primeira palavra aparecer no painel',
    buckets: [0.25, 0.5, 1, 2, 4, 8, 15, 30],
    registers: [this.registry],
  });
  readonly assistantTokens = new Counter({
    name: 'envmon_assistant_tokens_total',
    help: 'Tokens gerados pelo modelo local',
    registers: [this.registry],
  });
  readonly assistantTokensPerSecond = new Gauge({
    name: 'envmon_assistant_tokens_per_second',
    help: 'Velocidade de geração da última resposta',
    registers: [this.registry],
  });

  readonly assistantPhase = new Histogram({
    name: 'envmon_assistant_phase_seconds',
    help: 'Tempo de cada etapa da resposta: load (carregar modelo), prefill (ler o prompt), generate (escrever)',
    labelNames: ['phase'] as const,
    buckets: [0.1, 0.5, 1, 2, 5, 10, 20, 40, 80],
    registers: [this.registry],
  });
  readonly assistantPromptTokens = new Gauge({
    name: 'envmon_assistant_prompt_tokens',
    help: 'Tokens que o modelo precisou ler na última pergunta (fora do cache)',
    registers: [this.registry],
  });
  readonly assistantPrefillTokensPerSecond = new Gauge({
    name: 'envmon_assistant_prefill_tokens_per_second',
    help: 'Velocidade de leitura do prompt na última pergunta',
    registers: [this.registry],
  });
  readonly assistantColdStarts = new Counter({
    name: 'envmon_assistant_cold_starts_total',
    help: 'Respostas que precisaram carregar o modelo do disco antes de começar',
    registers: [this.registry],
  });
  readonly assistantThinkingResponses = new Counter({
    name: 'envmon_assistant_thinking_responses_total',
    help: 'Respostas em que o modelo gerou raciocínio escondido (deixa tudo mais lento)',
    registers: [this.registry],
  });

  // ---- Telegram ----
  readonly telegramMessages = new Counter({
    name: 'envmon_telegram_messages_total',
    help: 'Mensagens enviadas ao Telegram por tipo e resultado (ok, error, suppressed)',
    labelNames: ['kind', 'result'] as const,
    registers: [this.registry],
  });
  readonly telegramCommands = new Counter({
    name: 'envmon_telegram_commands_total',
    help: 'Comandos recebidos pelo bot',
    labelNames: ['command'] as const,
    registers: [this.registry],
  });

  constructor() {
    // CPU, memória, event loop lag e GC do processo Node
    collectDefaultMetrics({ register: this.registry, prefix: 'envmon_backend_' });
    this.mqttConnected.set(0);
    // Começam em zero, para os painéis e alertas terem série desde o início.
    for (const kind of ['telemetry', 'status', 'anomaly', 'inference']) {
      this.mqttInvalid.inc({ kind }, 0);
      this.mqttMessages.inc({ kind }, 0);
    }
  }
}
