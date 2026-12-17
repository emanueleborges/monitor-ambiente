import { Injectable, Logger } from '@nestjs/common';
import { readFileSync, statSync } from 'node:fs';
import { config } from '../config';
import { TelegramService } from '../notify/telegram.service';
import { MetricsService } from '../observability/metrics.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { StorageService } from '../storage/storage.service';
import { SecurityEvent } from '../storage/types';
import { keyFingerprint, parseKey, RejectReason, verifyMessage } from './signature';

export type Decision =
  | { accept: true; body: Record<string, unknown>; verified: boolean }
  | { accept: false; reason: RejectReason };

const MODE_VALUE = { off: 0, monitor: 1, enforce: 2 } as const;
const KEYS_RECHECK_MS = 10_000;

/**
 * Integridade das leituras dos sensores.
 *  - Confere a assinatura HMAC-SHA256 de cada leitura com a chave do sensor (tempo constante).
 *  - Impede repetição: o contador (boot, seq) precisa crescer; o último aceito fica no SQLite.
 *  - Registra os eventos, conta nas métricas, avisa no Telegram e no painel.
 * Só leituras aceitas seguem para o banco e para a IA (tópico envmon/<id>/verified).
 */
@Injectable()
export class SecurityService {
  private readonly log = new Logger(SecurityService.name);
  private keys = new Map<string, Buffer>();
  private keysMtime = -1;
  private keysCheckedAt = 0;
  mode = config.signatureMode;

  constructor(
    private readonly storage: StorageService,
    private readonly metrics: MetricsService,
    private readonly telegram: TelegramService,
    private readonly realtime: RealtimeGateway,
  ) {
    this.metrics.securityMode.set(MODE_VALUE[this.mode]);
    this.reloadKeys(true);
  }

  /** Recarrega o arquivo de chaves quando ele muda (novo sensor), sem reiniciar o backend. */
  reloadKeys(force = false) {
    const now = Date.now();
    if (!force && now - this.keysCheckedAt < KEYS_RECHECK_MS) return;
    this.keysCheckedAt = now;
    let mtime: number;
    try {
      mtime = statSync(config.deviceKeysFile).mtimeMs;
    } catch {
      if (this.keys.size || force) {
        if (this.mode !== 'off') this.log.warn(`arquivo de chaves ${config.deviceKeysFile} não encontrado: nenhum sensor tem chave`);
        this.keys = new Map();
        this.metrics.securityKeys.set(0);
      }
      this.keysMtime = -1;
      return;
    }
    if (!force && mtime === this.keysMtime) return;
    this.keysMtime = mtime;
    try {
      const raw = JSON.parse(readFileSync(config.deviceKeysFile, 'utf8')) as Record<string, unknown>;
      const next = new Map<string, Buffer>();
      for (const [id, hex] of Object.entries(raw)) {
        const k = parseKey(hex);
        if (k) next.set(id, k);
        else this.log.warn(`chave inválida para o sensor ${id} (esperado: hexadecimal)`);
      }
      this.keys = next;
      this.metrics.securityKeys.set(next.size);
      this.log.log(`chaves de assinatura carregadas: ${[...next.keys()].join(', ') || 'nenhuma'} (modo ${this.mode})`);
    } catch (e) {
      this.log.error(`não consegui ler ${config.deviceKeysFile}: ${(e as Error).message}`);
    }
  }

  get knownDevices() {
    return [...this.keys.keys()];
  }

  /** Decide se a leitura segue adiante. Nunca lança exceção. */
  check(deviceId: string, payload: Buffer, now = Date.now()): Decision {
    if (this.mode === 'off') {
      try {
        const body = JSON.parse(payload.toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) return { accept: false, reason: 'malformed' };
        return { accept: true, body, verified: false };
      } catch {
        return { accept: false, reason: 'malformed' };
      }
    }

    this.reloadKeys();
    const key = this.keys.get(deviceId) ?? null;
    const fp = key ? keyFingerprint(key) : '';
    const stored = this.storage.getCounter(deviceId);
    // Chave nova (sensor recadastrado) = contador recomeça do zero.
    const last = stored && stored.keyFp === fp ? stored : null;
    const r = verifyMessage(deviceId, payload, key, last);

    if (r.ok) {
      this.storage.setCounter(deviceId, r.counter.boot, r.counter.seq, fp, now);
      this.metrics.securityVerified.inc({ device: deviceId });
      const { sig: _sig, ...body } = r.body;
      return { accept: true, body, verified: true };
    }
    if (r.reason === 'malformed' && !r.body) return { accept: false, reason: 'malformed' };

    const allowed = this.mode === 'monitor';
    this.record({
      ts: now,
      source: 'signature',
      kind: r.reason,
      deviceId,
      action: allowed ? 'allowed' : 'rejected',
      detail: r.counter && last ? { boot: r.counter.boot, seq: r.counter.seq, lastBoot: last.boot, lastSeq: last.seq } : null,
    });
    if (allowed && r.body) {
      const { sig: _sig, ...body } = r.body;
      return { accept: true, body, verified: false };
    }
    return { accept: false, reason: r.reason };
  }

  /** Grava, conta, avisa o painel e o Telegram. Usado também pelos eventos do IDS. */
  record(e: Omit<SecurityEvent, 'id'>): SecurityEvent {
    const ev = this.storage.insertSecurityEvent(e);
    if (e.source === 'signature') {
      this.metrics.securityRejected.inc({ device: e.deviceId ?? '-', reason: e.kind, action: e.action });
      this.log.warn(`[${e.deviceId}] leitura ${e.action === 'allowed' ? 'aceita (modo monitor)' : 'descartada'}: ${e.kind}`);
    } else {
      this.metrics.idsEvents.inc({ kind: e.kind });
      this.log.warn(`[ids] ${e.kind}${e.deviceId ? ` em ${e.deviceId}` : ''}`);
    }
    this.realtime.emit('security', ev);
    void this.telegram.notifySecurity(ev);
    return ev;
  }

  /** Evento publicado pelo IDS em envmon/_ids/event. */
  recordIds(raw: unknown, now = Date.now()): SecurityEvent | null {
    if (!raw || typeof raw !== 'object') return null;
    const o = raw as Record<string, unknown>;
    if (typeof o.kind !== 'string' || !/^[a-z_]{2,32}$/.test(o.kind)) return null;
    const deviceId = typeof o.deviceId === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(o.deviceId) ? o.deviceId : null;
    const detail: Record<string, unknown> = {};
    if (o.detail && typeof o.detail === 'object') {
      for (const [k, v] of Object.entries(o.detail).slice(0, 12)) {
        if (!/^[a-zA-Z_]{1,24}$/.test(k)) continue;
        if (typeof v === 'number' && Number.isFinite(v)) detail[k] = v;
        else if (typeof v === 'string') detail[k] = v.slice(0, 120);
        else if (Array.isArray(v)) detail[k] = v.filter((x) => typeof x === 'string').slice(0, 5).map((x) => String(x).slice(0, 40));
      }
    }
    return this.record({ ts: now, source: 'ids', kind: o.kind, deviceId, action: 'detected', detail });
  }

  status() {
    return { mode: this.mode, devicesWithKey: this.knownDevices };
  }
}
