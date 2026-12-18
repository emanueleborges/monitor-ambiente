import { Injectable, Logger } from '@nestjs/common';
import { TelegramService } from '../notify/telegram.service';
import { MetricsService } from '../observability/metrics.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { StorageService } from '../storage/storage.service';
import { OpsEvent } from '../storage/types';

const KINDS = new Set(['pi_hot', 'pi_power', 'disk_full', 'forecast', 'anomaly', 'recovered', 'adapted']);

/** Sanitiza um valor vindo do MQTT (a sentinela é nossa, mas o tópico é da rede). */
function clean(v: unknown, depth = 0): unknown {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return v.slice(0, 200);
  if (typeof v === 'boolean' || v == null) return v ?? null;
  if (depth > 2) return null;
  if (Array.isArray(v)) return v.slice(0, 6).map((x) => clean(x, depth + 1));
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as object).slice(0, 16)) if (/^[a-zA-Z_]{1,24}$/.test(k)) out[k] = clean(x, depth + 1);
    return out;
  }
  return null;
}

/**
 * Alertas da sentinela (IA que vigia o Pi e os serviços): grava, mostra no painel e avisa no Telegram.
 * O estado ao vivo (saúde de cada métrica) chega retido em envmon/_sentinel/status.
 */
@Injectable()
export class OpsService {
  private readonly log = new Logger(OpsService.name);
  status: Record<string, unknown> | null = null;

  constructor(
    private readonly storage: StorageService,
    private readonly metrics: MetricsService,
    private readonly telegram: TelegramService,
    private readonly realtime: RealtimeGateway,
  ) {}

  onStatus(raw: unknown) {
    const st = clean(raw);
    if (!st || typeof st !== 'object') return;
    // a lista de métricas pode ter até 20 itens
    const r = raw as Record<string, unknown>;
    if (Array.isArray(r.metrics)) (st as any).metrics = r.metrics.slice(0, 20).map((m) => clean(m, 1));
    this.status = st as Record<string, unknown>;
    this.realtime.sentinelStatus = this.status;
    this.realtime.emit('sentinel', this.status);
  }

  onEvent(raw: unknown, now = Date.now()): OpsEvent | null {
    if (!raw || typeof raw !== 'object') return null;
    const o = raw as Record<string, unknown>;
    if (typeof o.kind !== 'string' || !KINDS.has(o.kind) || typeof o.title !== 'string') return null;
    const ev = this.storage.insertOpsEvent({
      ts: now, kind: o.kind, title: o.title.slice(0, 160), detail: (clean(o.detail) as Record<string, unknown>) ?? null,
    });
    this.metrics.opsEvents.inc({ kind: ev.kind });
    this.log.warn(`[sentinela] ${ev.title}`);
    this.realtime.emit('ops', ev);
    void this.telegram.notifyOps(ev);
    return ev;
  }
}
