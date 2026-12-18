import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { AssistantService } from '../assistant/assistant.service';
import { config } from '../config';
import { MetricsService } from '../observability/metrics.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { StorageService } from '../storage/storage.service';
import { Alert, OpsEvent, SecurityEvent } from '../storage/types';

/** Escapa texto para o modo HTML do Telegram. */
export const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const HELP = [
  '<b>EnvMon AI</b>, comandos:',
  '/status: leituras atuais de todos os sensores',
  '/incidentes: últimos incidentes',
  '/seguranca: eventos de segurança das últimas 24 h',
  '/sistema: saúde do Pi e dos serviços (vigiada pela IA)',
  '/pergunte &lt;texto&gt;: pergunta ao assistente (ex.: /pergunte por que deu o último alerta?)',
  'Ou mande a pergunta direto, sem comando.',
].join('\n');

/**
 * Notificações e comandos pelo Telegram.
 *  - Incidente aberto pela IA -> mensagem; ~45 s depois, a explicação do assistente como resposta.
 *  - Incidente encerrado -> resposta "voltou ao normal" na mesma conversa.
 *  - Alertas do Prometheus (via Alertmanager) -> mensagem.
 *  - Comandos /status, /incidentes, /pergunte, aceitos só do chat configurado.
 */
@Injectable()
export class TelegramService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(TelegramService.name);
  private readonly messageByAlert = new Map<number, number>(); // id do incidente -> id da mensagem
  private readonly lastOpenNotice = new Map<string, number>(); // sensor -> último aviso (anti-spam)
  private readonly lastSecurityNotice = new Map<string, number>(); // origem:tipo:sensor -> último aviso
  private readonly suppressedSecurity = new Map<string, number>(); // quantos eventos iguais ficaram sem aviso
  private polling = false;
  private pollAbort?: AbortController;
  private offset = 0;

  constructor(
    private readonly storage: StorageService,
    private readonly assistant: AssistantService,
    private readonly metrics: MetricsService,
    private readonly realtime: RealtimeGateway,
  ) {}

  get enabled() {
    return Boolean(config.telegramBotToken && config.telegramChatId);
  }

  onApplicationBootstrap() {
    if (!this.enabled) {
      this.log.log('Telegram desligado (defina TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID; veja scripts/setup-telegram.sh)');
      return;
    }
    this.log.log('Telegram ligado');
    if (config.telegramCommands) this.pollLoop().catch(() => {});
  }

  onModuleDestroy() {
    this.polling = false;
    this.pollAbort?.abort();
  }

  // ---------------------------------------------------------------- envio

  private async call<T = any>(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const url = `${config.telegramApiUrl}/bot${config.telegramBotToken}/${method}`;
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ?? AbortSignal.timeout(15_000),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } };
      if (data.ok) return data.result as T;
      // Limite do Telegram: ele diz quanto esperar.
      if (res.status === 429 && attempt < 3) {
        await new Promise((r) => setTimeout(r, ((data.parameters?.retry_after ?? 2) + 1) * 1000));
        continue;
      }
      throw new Error(`Telegram ${method}: ${res.status} ${data.description ?? ''}`.trim());
    }
  }

  /** Envia uma mensagem. Nunca lança erro: notificação falhar não pode derrubar a ingestão. */
  async send(kind: string, text: string, replyTo?: number): Promise<number | null> {
    if (!this.enabled) return null;
    try {
      const msg = await this.call<{ message_id: number }>('sendMessage', {
        chat_id: config.telegramChatId,
        text: text.slice(0, 4000),
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      });
      this.metrics.telegramMessages.inc({ kind, result: 'ok' });
      return msg.message_id;
    } catch (e) {
      this.metrics.telegramMessages.inc({ kind, result: 'error' });
      this.log.warn(`falha ao enviar (${kind}): ${(e as Error).message}`);
      return null;
    }
  }

  /** Texto de um serviço interno: tudo é escapado, exceto negrito simples (<b>...</b>). */
  async notifyText(kind: string, text: string): Promise<boolean> {
    if (!text.trim()) return false;
    const safe = esc(text.slice(0, 3500)).replace(/&lt;(\/?)b&gt;/g, '<$1b>');
    return (await this.send(kind.replace(/[^a-z_]/gi, '').slice(0, 30) || 'internal', safe)) != null;
  }

  // ---------------------------------------------------------------- incidentes da IA

  /** Chamado pela ingestão MQTT quando um incidente abre ou fecha. */
  onAlertChange(alert: Alert, change: 'opened' | 'closed') {
    if (!this.enabled) return;
    if (change === 'opened') this.notifyOpened(alert).catch(() => {});
    else this.notifyClosed(alert).catch(() => {});
  }

  private async notifyOpened(alert: Alert) {
    // Anti-spam: no máximo um aviso de abertura por sensor a cada TELEGRAM_COOLDOWN_MIN.
    const last = this.lastOpenNotice.get(alert.deviceId) ?? 0;
    if (Date.now() - last < config.telegramCooldownMs) {
      this.metrics.telegramMessages.inc({ kind: 'incident_opened', result: 'suppressed' });
      return;
    }
    this.lastOpenNotice.set(alert.deviceId, Date.now());

    const r = this.storage.devices().find((d) => d.id === alert.deviceId)?.latest;
    const isSensor = alert.source === 'sensor';
    const lines = [
      `${isSensor ? '🛠️' : '⚠️'} <b>${isSensor ? 'Falha de sensor' : 'Anomalia'} em ${esc(alert.deviceId)}</b>`,
      esc(alert.reason ?? 'padrão fora do normal'),
    ];
    if (r) lines.push(`🌡️ ${fmt(r.temperature)} °C · 💧 ${fmt(r.humidity, 0)} % · 🧭 ${fmt(r.pressure)} hPa`);
    lines.push(`🕒 ${time(alert.startTs)}${config.dashboardUrl ? ` · <a href="${esc(config.dashboardUrl)}">abrir painel</a>` : ''}`);
    const messageId = await this.send('incident_opened', lines.join('\n'));
    if (messageId == null) return;
    this.messageByAlert.set(alert.id, messageId);
    if (this.messageByAlert.size > 200) this.messageByAlert.delete(this.messageByAlert.keys().next().value!);

    // A explicação do assistente vem depois, quando já há dados "durante" o incidente para comparar.
    if (config.telegramExplain && this.assistant.enabled && !isSensor) {
      setTimeout(() => this.explain(alert, messageId).catch(() => {}), config.telegramExplainDelayMs);
    }
  }

  private async explain(alert: Alert, replyTo: number, attempt = 1) {
    const q = `Explique o incidente que começou às ${time(alert.startTs)} (${alert.reason ?? 'anomalia'}): o que mudou e qual a causa provável?`;
    const result = await this.askAssistant(alert.deviceId, q);
    if (result.busy && attempt < 3) {
      setTimeout(() => this.explain(alert, replyTo, attempt + 1).catch(() => {}), 30_000);
      return;
    }
    if (result.text) await this.send('incident_explained', `🤖 ${esc(result.text)}`, replyTo);
  }

  private async notifyClosed(alert: Alert) {
    const replyTo = this.messageByAlert.get(alert.id);
    if (replyTo == null) return; // não avisamos a abertura (anti-spam): não avisa o fim
    this.messageByAlert.delete(alert.id);
    const dur = alert.endTs ? duration(alert.endTs - alert.startTs) : '';
    await this.send('incident_closed', `✅ <b>${esc(alert.deviceId)}</b> voltou ao normal${dur ? ` depois de ${dur}` : ''}.`, replyTo);
  }

  // ---------------------------------------------------------------- alertas do Prometheus

  /** Webhook do Alertmanager (formato v4). */
  async onAlertmanager(payload: any) {
    const alerts: any[] = Array.isArray(payload?.alerts) ? payload.alerts.slice(0, 10) : [];
    for (const a of alerts) {
      const firing = a.status === 'firing';
      const sev = String(a.labels?.severity ?? 'warning');
      const icon = !firing ? '✅' : sev === 'critical' ? '🔥' : '🟠';
      const title = a.annotations?.summary ?? a.labels?.alertname ?? 'alerta';
      const lines = [
        `${icon} <b>${firing ? 'Alerta' : 'Resolvido'}: ${esc(a.labels?.alertname ?? '')}</b>`,
        esc(title),
      ];
      if (firing && a.startsAt) lines.push(`🕒 desde ${time(Date.parse(a.startsAt))} · severidade ${esc(sev)}`);
      await this.send(firing ? 'prometheus_firing' : 'prometheus_resolved', lines.join('\n'));
    }
    return { received: alerts.length };
  }

  // ---------------------------------------------------------------- comandos

  private async pollLoop() {
    this.polling = true;
    let backoff = 1000;
    while (this.polling) {
      try {
        this.pollAbort = new AbortController();
        const updates = await this.call<any[]>(
          'getUpdates',
          { offset: this.offset, timeout: 30, allowed_updates: ['message'] },
          AbortSignal.any([this.pollAbort.signal, AbortSignal.timeout(40_000)]),
        );
        backoff = 1000;
        for (const u of updates) {
          this.offset = Math.max(this.offset, u.update_id + 1);
          if (u.message) await this.handleMessage(u.message).catch((e) => this.log.warn(`comando falhou: ${e.message}`));
        }
      } catch (e) {
        if (!this.polling) break;
        this.log.debug(`getUpdates: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  private async handleMessage(msg: any) {
    const chatId = String(msg.chat?.id ?? '');
    const text = String(msg.text ?? '').trim();
    if (!text) return;
    // Segurança: só o chat configurado controla o bot. Qualquer outro recebe uma recusa e o id dele,
    // para ficar fácil configurar um grupo novo de propósito.
    if (chatId !== String(config.telegramChatId)) {
      this.metrics.telegramCommands.inc({ command: 'unauthorized' });
      this.log.warn(`mensagem de chat não autorizado ${chatId}`);
      await this.call('sendMessage', { chat_id: chatId, text: `Este bot é privado. (chat id: ${chatId})` }).catch(() => {});
      return;
    }

    const [rawCmd, ...rest] = text.split(/\s+/);
    const cmd = rawCmd.startsWith('/') ? rawCmd.split('@')[0].toLowerCase() : null;
    const arg = cmd ? rest.join(' ') : text;
    this.metrics.telegramCommands.inc({ command: cmd ?? 'pergunta' });

    if (cmd === '/start' || cmd === '/ajuda' || cmd === '/help') return void this.send('command', HELP);
    if (cmd === '/status') return void this.send('command', this.statusText());
    if (cmd === '/incidentes') return void this.send('command', this.alertsText());
    if (cmd === '/seguranca' || cmd === '/segurança') return void this.send('command', this.securityText());
    if (cmd === '/sistema') return void this.send('command', this.systemText());
    if (cmd === '/pergunte' || cmd === null) {
      if (!arg) return void this.send('command', 'Escreva a pergunta depois do comando. Ex.: /pergunte está tudo normal?');
      const devices = this.storage.devices();
      // "/pergunte quarto: ..." escolhe o sensor; senão usa o primeiro (ou o que estiver em alerta).
      const named = devices.find((d) => arg.toLowerCase().startsWith(`${d.id.toLowerCase()}:`));
      const device = named ?? devices.find((d) => d.openAlert) ?? devices[0];
      if (!device) return void this.send('command', 'Nenhum sensor cadastrado ainda.');
      const question = named ? arg.slice(device.id.length + 1).trim() : arg;
      await this.call('sendChatAction', { chat_id: config.telegramChatId, action: 'typing' }).catch(() => {});
      const r = await this.askAssistant(device.id, question.slice(0, 300));
      return void this.send('command', r.text ? `🤖 <b>${esc(device.id)}</b>: ${esc(r.text)}` : `⚠️ ${esc(r.error ?? 'sem resposta')}`, msg.message_id);
    }
    await this.send('command', `Não conheço o comando ${esc(cmd)}.\n\n${HELP}`);
  }

  private statusText(): string {
    const devices = this.storage.devices();
    if (!devices.length) return 'Nenhum sensor cadastrado ainda.';
    const inf = this.realtime?.inferenceStatus as { online?: boolean; modelVersion?: string; source?: string } | null;
    const model = !inf?.online
      ? '\n\n🧠 IA: fora do ar'
      : `\n\n🧠 Modelo ${esc(inf.modelVersion)} (${String(inf.source ?? '').startsWith('auto:') ? 'retreinado com os seus dados' : String(inf.source ?? '').startsWith('csv:') ? 'seus dados' : 'dados sintéticos'})`;
    return devices
      .map((d) => {
        const head = `${d.status === 'online' ? '🟢' : '⚪'} <b>${esc(d.id)}</b>${d.openAlert ? ` ⚠️ ${esc(d.openAlert.reason ?? 'em alerta')}` : ''}`;
        const r = d.latest;
        return r ? `${head}\n🌡️ ${fmt(r.temperature)} °C · 💧 ${fmt(r.humidity, 0)} % · 🧭 ${fmt(r.pressure)} hPa` : head;
      })
      .join('\n\n') + model;
  }

  /**
   * Aviso de segurança (assinatura rejeitada ou detecção do IDS). No máximo um aviso por
   * origem + tipo + sensor no intervalo anti-spam; os repetidos entram como contagem no próximo.
   */
  async notifySecurity(ev: SecurityEvent): Promise<boolean> {
    if (!this.enabled) return false;
    const key = `${ev.source}:${ev.kind}:${ev.deviceId ?? '-'}`;
    const last = this.lastSecurityNotice.get(key) ?? 0;
    if (ev.ts - last < config.telegramCooldownMs) {
      this.suppressedSecurity.set(key, (this.suppressedSecurity.get(key) ?? 0) + 1);
      return false;
    }
    this.lastSecurityNotice.set(key, ev.ts);
    const repeated = this.suppressedSecurity.get(key) ?? 0;
    this.suppressedSecurity.delete(key);
    const info = SECURITY_TEXT[ev.kind] ?? { icon: '🛡️', title: ev.kind };
    const action =
      ev.action === 'rejected' ? 'Mensagem descartada.' : ev.action === 'allowed' ? 'Aceita (modo monitor): ative o modo enforce.' : '';
    const d = ev.detail ?? {};
    const extra = [
      d.ip ? `IP ${esc(d.ip)}` : '',
      d.clientId ? `cliente ${esc(String(d.clientId).slice(0, 60))}` : '',
      d.username ? `usuário ${esc(d.username)}` : '',
      typeof d.count === 'number' ? `${d.count} no último minuto` : '',
      typeof d.score === 'number' ? `pontuação ${fmt(d.score as number, 2)}` : '',
      Array.isArray(d.top) && d.top.length ? `mais fora do normal: ${esc((d.top as string[]).join(', '))}` : '',
    ].filter(Boolean);
    const text = [
      `${info.icon} <b>Segurança: ${esc(info.title)}</b>${ev.deviceId ? ` em <b>${esc(ev.deviceId)}</b>` : ''}`,
      extra.join(' · '),
      action,
      repeated ? `(+${repeated} eventos iguais desde o último aviso)` : '',
      config.dashboardUrl ? `${esc(config.dashboardUrl)}/#seguranca` : '',
    ].filter(Boolean).join('\n');
    return (await this.send('security', text)) != null;
  }

  /** Alerta da sentinela (saúde do sistema). A sentinela já evita repetir; aqui só formata. */
  async notifyOps(ev: OpsEvent): Promise<boolean> {
    if (!this.enabled) return false;
    const d = (ev.detail ?? {}) as Record<string, any>;
    const top = Array.isArray(d.top) ? (d.top as any[]).map((t) => `• ${esc(t?.text ?? '')}`) : [];
    const text = [
      `${OPS_ICON[ev.kind] ?? '🩺'} <b>${esc(ev.title)}</b>`,
      ...top,
      d.hint ? `💡 ${esc(d.hint)}` : '',
      ev.kind === 'anomaly' ? 'Use /sistema para ver todas as métricas.' : '',
      config.dashboardUrl ? `${esc(config.dashboardUrl)}/#sistema` : '',
    ].filter(Boolean).join('\n');
    return (await this.send('ops', text)) != null;
  }

  private systemText(): string {
    const st = this.realtime?.sentinelStatus as any;
    if (!st?.online) return '🩺 A sentinela não está rodando (serviço <code>sentinel</code>).';
    const head =
      st.state === 'learning'
        ? `🩺 <b>Sistema</b>: IA aprendendo o normal (${Math.round((st.progress ?? 0) * 100)}% de ${st.learnHours ?? 24} h)`
        : st.state === 'anomaly'
          ? '🩺 <b>Sistema fora do padrão</b>'
          : '🩺 <b>Sistema normal</b>';
    const icon = (s: string) => (s === 'critical' ? '🔴' : s === 'warning' ? '🟡' : s === 'ok' ? '🟢' : '⚪');
    const lines = ((st.metrics ?? []) as any[])
      .filter((m) => m && m.value != null)
      .map((m) => {
        const v = Number(m.value);
        const val = Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2);
        const normal = Array.isArray(m.normal) ? ` (normal ${fmt(m.normal[0], 1)}–${fmt(m.normal[1], 1)})` : '';
        return `${icon(m.state)} ${esc(m.label)}: <b>${val}${esc(m.unit ?? '')}</b>${normal}`;
      });
    const recent = this.storage.opsEvents(Date.now() - 86_400_000, 3).map((e) => `• ${time(e.ts)} ${esc(e.title)}`);
    return [head, st.prometheus === false ? '⚠️ Prometheus desligado: só métricas do Pi' : '', ...lines,
      recent.length ? '\n<b>Últimos alertas (24 h)</b>' : '', ...recent].filter(Boolean).join('\n');
  }

  private securityText(): string {
    const since = Date.now() - 86_400_000;
    const summary = this.storage.securitySummary(since);
    if (!summary.length) return '🛡️ Nenhum evento de segurança nas últimas 24 h.';
    const lines = summary.slice(0, 12).map((r) => {
      const info = SECURITY_TEXT[r.kind] ?? { icon: '🛡️', title: r.kind };
      return `${info.icon} ${esc(info.title)}: <b>${r.count}</b> (último ${time(r.lastTs)})`;
    });
    return `🛡️ <b>Segurança, últimas 24 h</b>\n${lines.join('\n')}`;
  }

  private alertsText(): string {
    const list = this.storage.alerts(null, 8);
    if (!list.length) return 'Nenhum incidente registrado. ✅';
    return '<b>Últimos incidentes</b>\n' + list
      .map((a) => `${a.endTs ? '✅' : '⚠️'} ${time(a.startTs)} · ${esc(a.deviceId)}: ${esc(a.reason ?? 'anomalia')}${a.endTs ? ` (${duration(a.endTs - a.startTs)})` : ' (em andamento)'}`)
      .join('\n');
  }

  /** Usa o mesmo assistente do painel, juntando o texto em vez de mandar em streaming. */
  private async askAssistant(deviceId: string, question: string): Promise<{ text?: string; error?: string; busy?: boolean }> {
    if (!this.assistant.enabled) return { error: 'O assistente está desligado no Pi.' };
    let text = '';
    const ctrl = new AbortController();
    for await (const ev of this.assistant.ask(deviceId, question, ctrl.signal)) {
      if (ev.type === 'token') text += ev.text;
      if (ev.type === 'error') return { error: ev.message, busy: ev.message.includes('outra pergunta') };
    }
    return { text: text.trim() };
  }
}

const numFmt = new Map<number, Intl.NumberFormat>();
function fmt(v: number, d = 1) {
  if (!numFmt.has(d)) numFmt.set(d, new Intl.NumberFormat('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d }));
  return numFmt.get(d)!.format(v);
}
function time(ts: number) {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: config.timeZone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(ts);
}
function duration(ms: number) {
  const m = Math.round(ms / 60000);
  return m < 1 ? `${Math.max(1, Math.round(ms / 1000))} s` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Nome amigável de cada tipo de evento de segurança. */
export const SECURITY_TEXT: Record<string, { icon: string; title: string }> = {
  unknown_device: { icon: '❓', title: 'sensor desconhecido' },
  missing_signature: { icon: '✍️', title: 'mensagem sem assinatura' },
  bad_signature: { icon: '🚫', title: 'assinatura inválida (mensagem forjada ou alterada)' },
  device_mismatch: { icon: '🎭', title: 'sensor se passando por outro' },
  replay: { icon: '🔁', title: 'mensagem antiga repetida (replay)' },
  malformed: { icon: '🧩', title: 'mensagem malformada' },
  brute_force: { icon: '🔑', title: 'tentativas de senha no broker' },
  connection_storm: { icon: '🌪️', title: 'excesso de conexões no broker' },
  flood: { icon: '🌊', title: 'sensor mandando mensagens demais' },
  new_client: { icon: '🆕', title: 'cliente novo no broker' },
  new_ip: { icon: '📍', title: 'IP novo conectando no broker' },
  acl_denied: { icon: '⛔', title: 'tentativa de publicar em tópico proibido' },
  anomaly: { icon: '🧠', title: 'tráfego MQTT fora do padrão (IA)' },
  adapted: { icon: '🔄', title: 'novo padrão de tráfego aprendido (IA)' },
};

const OPS_ICON: Record<string, string> = {
  pi_hot: '🌡️', pi_power: '🔌', disk_full: '💾', forecast: '📈', anomaly: '🧠', recovered: '✅', adapted: '🔄',
};
