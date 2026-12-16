import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { config } from '../config';
import { MetricsService } from '../observability/metrics.service';
import { StorageService } from '../storage/storage.service';
import { buildContext, SYSTEM_PROMPT } from './context.builder';

const HOUR = 3_600_000;

/**
 * Onde o tempo de uma resposta foi gasto. Os quatro números vêm do próprio Ollama
 * e são a base da auditoria de lentidão:
 *   load     -> carregar o modelo do cartão SD para a RAM (só quando ele não estava carregado)
 *   prefill  -> o modelo "ler" o prompt (regras + dados); cresce com o tamanho do contexto
 *   generate -> escrever a resposta, token a token; cresce com o tamanho da resposta
 *   thinking -> raciocínio interno que o modelo gerou e não aparece para o usuário (deveria ser zero)
 */
export interface Timing {
  model: string;
  durationMs: number;
  firstTokenMs: number | null;
  loadMs: number;
  promptTokens: number;
  prefillMs: number;
  prefillTokensPerSecond: number | null;
  tokens: number;
  generateMs: number;
  tokensPerSecond: number | null;
  thinkingChars: number;
  coldStart: boolean;
}

export type AssistantEvent =
  | { type: 'token'; text: string }
  | { type: 'status'; text: string }
  | ({ type: 'done' } & Timing)
  | { type: 'error'; message: string };

interface OllamaChunk {
  message?: { content?: string; thinking?: string };
  done?: boolean;
  error?: string;
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  eval_count?: number;
  eval_duration?: number;
}

const ms = (ns?: number) => (ns ? Math.round(ns / 1e6) : 0);
const rate = (count?: number, ns?: number) => (count && ns ? Math.round((count / (ns / 1e9)) * 10) / 10 : null);

/**
 * Assistente com modelo de linguagem LOCAL (Ollama no próprio Raspberry Pi).
 * Nada sai da rede: os dados do ambiente e as perguntas ficam no Pi.
 */
@Injectable()
export class AssistantService implements OnApplicationBootstrap {
  private readonly log = new Logger(AssistantService.name);
  private busy = false; // a CPU do Pi gera uma resposta por vez

  constructor(
    private readonly storage: StorageService,
    private readonly metrics: MetricsService,
  ) {}

  get enabled() {
    return Boolean(config.ollamaUrl);
  }

  /** keep_alive do Ollama: "-1" (sempre carregado) vira número; "30m" continua texto. */
  private get keepAlive(): string | number {
    return /^-?\d+$/.test(config.assistantKeepAlive) ? Number(config.assistantKeepAlive) : config.assistantKeepAlive;
  }

  private body(messages: { role: string; content: string }[], numPredict: number) {
    return JSON.stringify({
      model: config.assistantModel,
      stream: true,
      think: false, // modelos com "raciocínio" ficam muito lentos no Pi; a resposta direta basta
      keep_alive: this.keepAlive,
      options: {
        temperature: 0.2,
        num_ctx: config.assistantNumCtx,
        num_predict: numPredict,
        ...(config.assistantNumThread ? { num_thread: config.assistantNumThread } : {}),
      },
      messages,
    });
  }

  /**
   * Aquecimento: ao iniciar, carrega o modelo na RAM e processa as regras fixas (system prompt),
   * que ficam no cache do Ollama. A primeira pergunta real não paga esse custo.
   */
  async onApplicationBootstrap() {
    if (!this.enabled || !config.assistantWarmup) return;
    setTimeout(() => this.warmup().catch(() => {}), 5000);
  }

  async warmup(attempt = 1): Promise<void> {
    const started = Date.now();
    try {
      const res = await fetch(`${config.ollamaUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(config.assistantTimeoutMs),
        body: this.body([{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: 'Responda só: ok' }], 2),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await res.text();
      this.log.log(`modelo ${config.assistantModel} aquecido em ${Date.now() - started} ms`);
    } catch (e) {
      // Ollama ainda subindo ou modelo não baixado: tenta de novo algumas vezes, sem travar nada.
      if (attempt < 6) setTimeout(() => this.warmup(attempt + 1).catch(() => {}), 30_000);
      else this.log.warn(`aquecimento falhou: ${(e as Error).message}`);
    }
  }

  /** O Ollama responde, o modelo foi baixado e já está carregado na RAM? */
  async status() {
    const base = { enabled: this.enabled, model: config.assistantModel, busy: this.busy };
    if (!this.enabled) return { ...base, available: false, modelReady: false, loaded: false };
    try {
      const want = config.assistantModel.includes(':') ? config.assistantModel : `${config.assistantModel}:latest`;
      const [tags, ps] = await Promise.all([
        fetch(`${config.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json() as Promise<any>),
        fetch(`${config.ollamaUrl}/api/ps`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json() as Promise<any>).catch(() => ({ models: [] })),
      ]);
      const match = (m: { name: string; model?: string }) => m.name === want || m.model === want;
      return {
        ...base,
        available: true,
        modelReady: (tags.models ?? []).some(match),
        loaded: (ps.models ?? []).some(match),
      };
    } catch {
      return { ...base, available: false, modelReady: false, loaded: false };
    }
  }

  /** Dados reais do sensor em texto, prontos para o modelo. Exposto também para depuração. */
  context(deviceId: string): string | null {
    const now = Date.now();
    const device = this.storage.devices().find((d) => d.id === deviceId);
    if (!device) return null;
    const alerts = this.storage
      .alerts(deviceId, config.assistantMaxAlerts)
      .filter((a) => (a.endTs ?? now) >= now - 24 * HOUR)
      .map((alert) => ({
        alert,
        during: this.storage.rangeStats(deviceId, alert.startTs, alert.endTs ?? now),
        before: this.storage.rangeStats(deviceId, alert.startTs - 10 * 60_000, alert.startTs),
      }));
    return buildContext({
      now,
      device,
      stats24h: this.storage.stats(deviceId, now - 24 * HOUR),
      hourly: this.storage.readings(deviceId, now - 6 * HOUR, now, 6),
      alerts,
      timeZone: config.timeZone,
    });
  }

  /** Gera a resposta em streaming. `signal` cancela a geração se o painel fechar a conexão. */
  async *ask(deviceId: string, question: string, signal: AbortSignal): AsyncGenerator<AssistantEvent> {
    const started = Date.now();
    let firstTokenAt: number | null = null;
    let tokens = 0;
    let thinkingChars = 0;
    let warnedThinking = false;
    const end = (outcome: string) => {
      this.metrics.assistantRequests.inc({ outcome });
      this.metrics.assistantDuration.observe({ outcome }, (Date.now() - started) / 1000);
    };

    if (!this.enabled) {
      end('disabled');
      yield { type: 'error', message: 'Assistente desativado. Suba com: docker compose --profile assistant up -d' };
      return;
    }
    const data = this.context(deviceId);
    if (!data) {
      end('bad_request');
      yield { type: 'error', message: `Sensor "${deviceId}" não encontrado.` };
      return;
    }
    if (this.busy) {
      end('busy');
      yield { type: 'error', message: 'O assistente está respondendo outra pergunta. Tente de novo em alguns segundos.' };
      return;
    }

    this.busy = true;
    try {
      const res = await fetch(`${config.ollamaUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(config.assistantTimeoutMs)]),
        // As regras fixas vêm primeiro e são idênticas em toda pergunta: o Ollama reaproveita
        // esse trecho do cache e só precisa "ler" os dados e a pergunta.
        body: this.body(
          [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: `DADOS:\n${data}\n\nPERGUNTA: ${question}` },
          ],
          config.assistantNumPredict,
        ),
      });
      if (!res.ok || !res.body) {
        const detail = await res.text().catch(() => '');
        throw new Error(res.status === 404 ? `modelo "${config.assistantModel}" não encontrado; rode scripts/setup-assistant.sh` : `Ollama respondeu ${res.status} ${detail.slice(0, 120)}`);
      }

      let final: OllamaChunk = {};
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as OllamaChunk;
          if (msg.error) throw new Error(msg.error);

          // Raciocínio escondido: o usuário só vê "pensando" enquanto o tempo passa.
          if (msg.message?.thinking) {
            thinkingChars += msg.message.thinking.length;
            if (!warnedThinking) {
              warnedThinking = true;
              yield { type: 'status', text: 'O modelo está raciocinando antes de responder (isso deixa tudo mais lento)…' };
            }
          }
          const text = msg.message?.content ?? '';
          if (text) {
            if (firstTokenAt == null) {
              firstTokenAt = Date.now();
              this.metrics.assistantFirstToken.observe((firstTokenAt - started) / 1000);
            }
            tokens++;
            yield { type: 'token', text };
          }
          if (msg.done) final = msg;
        }
      }

      const timing: Timing = {
        model: config.assistantModel,
        durationMs: Date.now() - started,
        firstTokenMs: firstTokenAt ? firstTokenAt - started : null,
        loadMs: ms(final.load_duration),
        promptTokens: final.prompt_eval_count ?? 0,
        prefillMs: ms(final.prompt_eval_duration),
        prefillTokensPerSecond: rate(final.prompt_eval_count, final.prompt_eval_duration),
        tokens: final.eval_count ?? tokens,
        generateMs: ms(final.eval_duration),
        tokensPerSecond: rate(final.eval_count, final.eval_duration),
        thinkingChars,
        coldStart: ms(final.load_duration) > 1500,
      };
      this.record(timing);
      end('ok');
      yield { type: 'done', ...timing };
    } catch (e) {
      if (signal.aborted) {
        end('cancelled');
        return;
      }
      const message = (e as Error).name === 'TimeoutError'
        ? 'O modelo demorou demais para responder.'
        : (e as Error).message.includes('fetch failed')
          ? 'Não consegui falar com o Ollama. Ele está rodando? (docker compose --profile assistant up -d)'
          : (e as Error).message;
      this.log.warn(`assistente falhou: ${message}`);
      end('error');
      yield { type: 'error', message };
    } finally {
      this.busy = false;
    }
  }

  /** Métricas e um log estruturado por resposta: é daqui que sai o diagnóstico da lentidão. */
  private record(t: Timing) {
    const m = this.metrics;
    m.assistantTokens.inc(t.tokens);
    if (t.tokensPerSecond != null) m.assistantTokensPerSecond.set(t.tokensPerSecond);
    m.assistantPhase.observe({ phase: 'load' }, t.loadMs / 1000);
    m.assistantPhase.observe({ phase: 'prefill' }, t.prefillMs / 1000);
    m.assistantPhase.observe({ phase: 'generate' }, t.generateMs / 1000);
    m.assistantPromptTokens.set(t.promptTokens);
    if (t.prefillTokensPerSecond != null) m.assistantPrefillTokensPerSecond.set(t.prefillTokensPerSecond);
    if (t.coldStart) m.assistantColdStarts.inc();
    if (t.thinkingChars > 0) m.assistantThinkingResponses.inc();

    const bottleneck = this.bottleneck(t);
    this.log.log({ event: 'assistant_timing', ...t, bottleneck });
    if (t.thinkingChars > 0) {
      this.log.warn(`o modelo gerou ${t.thinkingChars} caracteres de raciocínio escondido; use um modelo sem "thinking" (ex.: qwen2.5:1.5b) ou atualize o Ollama`);
    }
  }

  private bottleneck(t: Timing): string {
    const parts = { carregar_modelo: t.loadMs, ler_prompt: t.prefillMs, gerar_resposta: t.generateMs };
    return Object.entries(parts).sort((a, b) => b[1] - a[1])[0][0];
  }
}
