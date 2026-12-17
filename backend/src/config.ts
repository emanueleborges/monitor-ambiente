export const config = {
  port: Number(process.env.PORT ?? 3000),
  mqttUrl: process.env.MQTT_URL ?? 'mqtt://localhost:1883',
  /** Usuário/senha do broker (modo seguro). Senha vazia = conexão anônima. */
  mqttUsername: process.env.MQTT_USERNAME ?? '',
  mqttPassword: process.env.MQTT_PASSWORD ?? '',
  /**
   * Assinatura HMAC das leituras:
   *  off      aceita tudo (padrão, para começar sem configurar nada);
   *  monitor  aceita tudo, mas registra e avisa o que viria sem assinatura válida;
   *  enforce  descarta mensagens sem assinatura válida ou repetidas.
   */
  signatureMode: (['off', 'monitor', 'enforce'].includes(process.env.SIGNATURE_MODE ?? '') ? process.env.SIGNATURE_MODE : 'off') as
    | 'off'
    | 'monitor'
    | 'enforce',
  /** JSON { "sala": "<64 hex>", ... } gerado por scripts/setup-mqtt-security.sh. */
  deviceKeysFile: process.env.DEVICE_KEYS_FILE ?? './secrets/device-keys.json',
  dbPath: process.env.DB_PATH ?? './data/envmon.db',
  retentionDays: Number(process.env.RETENTION_DAYS ?? 30),
  /** Sem leitura há este tempo, o dispositivo aparece como offline mesmo sem o Last Will. */
  staleAfterMs: Number(process.env.STALE_AFTER_MS ?? 30_000),
  corsOrigin: process.env.CORS_ORIGIN ?? '*',
  /** Requisições por minuto por IP na API REST. */
  rateLimitPerMinute: Number(process.env.RATE_LIMIT_PER_MINUTE ?? 300),
  /** json (padrão em produção) ou text (mais legível em desenvolvimento). */
  /** Assistente: URL do Ollama. Vazio = assistente desligado. */
  ollamaUrl: (process.env.OLLAMA_URL ?? '').replace(/\/$/, ''),
  assistantModel: process.env.ASSISTANT_MODEL ?? 'qwen3.5:2b',
  assistantTimeoutMs: Number(process.env.ASSISTANT_TIMEOUT_MS ?? 180_000),
  /** -1 = modelo sempre na RAM (sem recarregar do cartão SD a cada pergunta). Ex.: "30m" para liberar memória. */
  assistantKeepAlive: process.env.ASSISTANT_KEEP_ALIVE ?? '-1',
  /** Janela de contexto: o prompt tem ~800 tokens; 2048 sobra e usa menos RAM que 4096. */
  assistantNumCtx: Number(process.env.ASSISTANT_NUM_CTX ?? 2048),
  /** Tamanho máximo da resposta. No Pi, cada token custa ~0,1–0,2 s. */
  assistantNumPredict: Number(process.env.ASSISTANT_NUM_PREDICT ?? 220),
  /** Threads de CPU para o modelo (0 = o Ollama decide). */
  assistantNumThread: Number(process.env.ASSISTANT_NUM_THREAD ?? 0),
  assistantWarmup: (process.env.ASSISTANT_WARMUP ?? 'true') !== 'false',
  /** Quantos incidentes recentes entram no contexto (cada um custa ~80 tokens de leitura). */
  assistantMaxAlerts: Number(process.env.ASSISTANT_MAX_ALERTS ?? 3),
  /** Fuso usado nos horários que o assistente cita. */
  timeZone: process.env.TZ || 'America/Sao_Paulo',
  /** Telegram (vazio = desligado). Configure com scripts/setup-telegram.sh. */
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN ?? '',
  telegramChatId: process.env.TELEGRAM_CHAT_ID ?? '',
  telegramApiUrl: (process.env.TELEGRAM_API_URL ?? 'https://api.telegram.org').replace(/\/$/, ''),
  /** Aceita comandos (/status, /pergunte...) além de mandar avisos. */
  telegramCommands: (process.env.TELEGRAM_COMMANDS ?? 'true') !== 'false',
  /** Manda a explicação do assistente como resposta ao aviso de incidente. */
  telegramExplain: (process.env.TELEGRAM_EXPLAIN ?? 'true') !== 'false',
  telegramExplainDelayMs: Number(process.env.TELEGRAM_EXPLAIN_DELAY_S ?? 45) * 1000,
  /** No máximo um aviso de incidente por sensor nesse intervalo. */
  telegramCooldownMs: Number(process.env.TELEGRAM_COOLDOWN_MIN ?? 10) * 60_000,
  /** Link do painel nas mensagens (ex.: http://raspberrypi.local). */
  dashboardUrl: process.env.DASHBOARD_URL ?? '',
  logFormat: process.env.LOG_FORMAT ?? (process.env.NODE_ENV === 'production' ? 'json' : 'text'),
};

export const FEATURES = ['temperature', 'humidity', 'pressure'] as const;
export type Feature = (typeof FEATURES)[number];
