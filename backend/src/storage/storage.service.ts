import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { config } from '../config';
import { Alert, Device, EdgeResult, OpsEvent, Reading, Score, SecurityEvent } from './types';

/**
 * Persistência em SQLite usando o módulo nativo do Node (node:sqlite):
 * nada para compilar no Raspberry Pi e nenhum servidor de banco a mais.
 * Para alguns sensores a 1 leitura / 5 s isso sobra: ~17 mil linhas por dia por sensor.
 */
@Injectable()
export class StorageService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(StorageService.name);
  private db: DatabaseSync;
  private stmt: Record<string, StatementSync> = {};
  private cleanupTimer?: NodeJS.Timeout;

  onModuleInit() {
    if (config.dbPath !== ':memory:') mkdirSync(dirname(config.dbPath), { recursive: true });
    this.db = new DatabaseSync(config.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;      -- escrita concorrente com leitura (e menos desgaste do cartão)
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'offline',
        last_seen INTEGER, first_seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS readings (
        device_id TEXT NOT NULL, ts INTEGER NOT NULL,
        temperature REAL NOT NULL, humidity REAL NOT NULL, pressure REAL NOT NULL, rssi INTEGER
      );
      CREATE INDEX IF NOT EXISTS readings_device_ts ON readings(device_id, ts);
      CREATE TABLE IF NOT EXISTS scores (
        device_id TEXT NOT NULL, ts INTEGER NOT NULL, score REAL, threshold REAL NOT NULL,
        is_anomaly INTEGER NOT NULL, source TEXT, reason TEXT, components TEXT
      );
      CREATE INDEX IF NOT EXISTS scores_device_ts ON scores(device_id, ts);
      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL,
        start_ts INTEGER NOT NULL, end_ts INTEGER, reason TEXT, source TEXT, max_score REAL
      );
      CREATE INDEX IF NOT EXISTS alerts_device_start ON alerts(device_id, start_ts);
      -- Segurança: último contador (boot, seq) aceito de cada sensor, contra repetição de mensagens
      CREATE TABLE IF NOT EXISTS device_counters (
        device_id TEXT PRIMARY KEY, boot INTEGER NOT NULL, seq INTEGER NOT NULL,
        key_fp TEXT NOT NULL, updated_ts INTEGER NOT NULL
      );
      -- Eventos de segurança: assinatura rejeitada (backend) e detecções do IDS
      CREATE TABLE IF NOT EXISTS security_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, source TEXT NOT NULL,
        kind TEXT NOT NULL, device_id TEXT, action TEXT NOT NULL, detail TEXT
      );
      CREATE INDEX IF NOT EXISTS security_events_ts ON security_events(ts);
      -- Saúde do sistema: alertas da sentinela (observabilidade com IA)
      CREATE TABLE IF NOT EXISTS ops_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL,
        title TEXT NOT NULL, detail TEXT
      );
      CREATE INDEX IF NOT EXISTS ops_events_ts ON ops_events(ts);
    `);

    const s = (sql: string) => this.db.prepare(sql);
    this.stmt = {
      upsertDevice: s(`INSERT INTO devices (id, status, last_seen, first_seen) VALUES (?, ?, ?, ?)
                       ON CONFLICT(id) DO UPDATE SET status = excluded.status,
                       last_seen = COALESCE(excluded.last_seen, devices.last_seen)`),
      insertReading: s(`INSERT INTO readings (device_id, ts, temperature, humidity, pressure, rssi) VALUES (?, ?, ?, ?, ?, ?)`),
      insertScore: s(`INSERT INTO scores (device_id, ts, score, threshold, is_anomaly, source, reason, components)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
      openAlert: s(`SELECT * FROM alerts WHERE device_id = ? AND end_ts IS NULL ORDER BY start_ts DESC LIMIT 1`),
      insertAlert: s(`INSERT INTO alerts (device_id, start_ts, reason, source, max_score) VALUES (?, ?, ?, ?, ?)`),
      bumpAlert: s(`UPDATE alerts SET max_score = MAX(COALESCE(max_score, 0), COALESCE(?, 0)) WHERE id = ?`),
      closeAlert: s(`UPDATE alerts SET end_ts = ? WHERE id = ?`),
      alertById: s(`SELECT * FROM alerts WHERE id = ?`),
      devices: s(`SELECT * FROM devices ORDER BY id`),
      latestReading: s(`SELECT * FROM readings WHERE device_id = ? ORDER BY ts DESC LIMIT 1`),
      latestScore: s(`SELECT * FROM scores WHERE device_id = ? ORDER BY ts DESC LIMIT 1`),
      readingsBucketed: s(`
        SELECT (ts / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket_ts, ROUND(AVG(temperature), 2) AS temperature,
               ROUND(AVG(humidity), 2) AS humidity, ROUND(AVG(pressure), 2) AS pressure
        FROM readings WHERE device_id = ? AND ts BETWEEN ? AND ? GROUP BY bucket_ts ORDER BY bucket_ts`),
      scoresBucketed: s(`
        SELECT (ts / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket_ts, MAX(score) AS score,
               MAX(threshold) AS threshold, MAX(is_anomaly) AS is_anomaly
        FROM scores WHERE device_id = ? AND ts BETWEEN ? AND ? GROUP BY bucket_ts ORDER BY bucket_ts`),
      stats: s(`
        SELECT COUNT(*) AS n,
          MIN(temperature) AS t_min, MAX(temperature) AS t_max, AVG(temperature) AS t_avg,
          MIN(humidity) AS h_min, MAX(humidity) AS h_max, AVG(humidity) AS h_avg,
          MIN(pressure) AS p_min, MAX(pressure) AS p_max, AVG(pressure) AS p_avg
        FROM readings WHERE device_id = ? AND ts >= ?`),
      statsRange: s(`
        SELECT COUNT(*) AS n,
          MIN(temperature) AS t_min, MAX(temperature) AS t_max, AVG(temperature) AS t_avg,
          MIN(humidity) AS h_min, MAX(humidity) AS h_max, AVG(humidity) AS h_avg,
          MIN(pressure) AS p_min, MAX(pressure) AS p_max, AVG(pressure) AS p_avg
        FROM readings WHERE device_id = ? AND ts BETWEEN ? AND ?`),
      alerts: s(`SELECT * FROM alerts WHERE (? IS NULL OR device_id = ?) ORDER BY start_ts DESC LIMIT ?`),
      exportRows: s(`SELECT ts, temperature, humidity, pressure FROM readings
                     WHERE device_id = ? AND ts BETWEEN ? AND ? ORDER BY ts`),
      getCounter: s(`SELECT boot, seq, key_fp FROM device_counters WHERE device_id = ?`),
      setCounter: s(`INSERT INTO device_counters (device_id, boot, seq, key_fp, updated_ts) VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT(device_id) DO UPDATE SET boot = excluded.boot, seq = excluded.seq,
                     key_fp = excluded.key_fp, updated_ts = excluded.updated_ts`),
      insertSecurityEvent: s(`INSERT INTO security_events (ts, source, kind, device_id, action, detail) VALUES (?, ?, ?, ?, ?, ?)`),
      securityEvents: s(`SELECT * FROM security_events WHERE ts >= ? ORDER BY ts DESC, id DESC LIMIT ?`),
      securitySummary: s(`SELECT source, kind, action, COUNT(*) AS n, MAX(ts) AS last_ts FROM security_events
                          WHERE ts >= ? GROUP BY source, kind, action ORDER BY n DESC`),
      insertOpsEvent: s(`INSERT INTO ops_events (ts, kind, title, detail) VALUES (?, ?, ?, ?)`),
      opsEvents: s(`SELECT * FROM ops_events WHERE ts >= ? ORDER BY ts DESC, id DESC LIMIT ?`),
      counts: s(`SELECT (SELECT COUNT(*) FROM readings) AS readings, (SELECT COUNT(*) FROM scores) AS scores,
                        (SELECT COUNT(*) FROM alerts) AS alerts`),
    };

    this.cleanup();
    this.cleanupTimer = setInterval(() => this.cleanup(), 3_600_000);
    this.log.log(`SQLite em ${config.dbPath} (retenção ${config.retentionDays} dias)`);
  }

  onModuleDestroy() {
    clearInterval(this.cleanupTimer);
    this.db?.close();
  }

  // ---------- escrita ----------

  touchDevice(id: string, status: 'online' | 'offline', ts: number | null) {
    this.stmt.upsertDevice.run(id, status, ts, ts ?? Date.now());
  }

  insertReading(r: Reading) {
    this.stmt.insertReading.run(r.deviceId, r.ts, r.temperature, r.humidity, r.pressure, r.rssi ?? null);
  }

  /** Grava a pontuação e mantém a tabela de incidentes. Retorna o alerta se ele abriu ou fechou agora. */
  insertScore(s: Score): { alert: Alert; change: 'opened' | 'closed' } | null {
    this.stmt.insertScore.run(
      s.deviceId, s.ts, s.score, s.threshold, s.isAnomaly ? 1 : 0, s.source, s.reason, JSON.stringify(s.components ?? {}),
    );
    const open = this.stmt.openAlert.get(s.deviceId) as any;
    if (s.isAnomaly && !open) {
      const res = this.stmt.insertAlert.run(s.deviceId, s.ts, s.reason, s.source, s.score);
      return { alert: this.mapAlert(this.stmt.alertById.get(Number(res.lastInsertRowid)))!, change: 'opened' };
    }
    if (s.isAnomaly && open) {
      this.stmt.bumpAlert.run(s.score, open.id);
      return null;
    }
    if (!s.isAnomaly && open) {
      this.stmt.closeAlert.run(s.ts, open.id);
      return { alert: this.mapAlert(this.stmt.alertById.get(open.id))!, change: 'closed' };
    }
    return null;
  }

  getCounter(deviceId: string): { boot: number; seq: number; keyFp: string } | null {
    const r = this.stmt.getCounter.get(deviceId) as any;
    return r ? { boot: r.boot, seq: r.seq, keyFp: r.key_fp } : null;
  }

  setCounter(deviceId: string, boot: number, seq: number, keyFp: string, ts: number) {
    this.stmt.setCounter.run(deviceId, boot, seq, keyFp, ts);
  }

  insertSecurityEvent(e: Omit<SecurityEvent, 'id'>): SecurityEvent {
    const res = this.stmt.insertSecurityEvent.run(
      e.ts, e.source, e.kind, e.deviceId, e.action, e.detail == null ? null : JSON.stringify(e.detail),
    );
    return { ...e, id: Number(res.lastInsertRowid) };
  }

  insertOpsEvent(e: Omit<OpsEvent, 'id'>): OpsEvent {
    const res = this.stmt.insertOpsEvent.run(e.ts, e.kind, e.title, e.detail == null ? null : JSON.stringify(e.detail));
    return { ...e, id: Number(res.lastInsertRowid) };
  }

  opsEvents(since: number, limit: number): OpsEvent[] {
    return (this.stmt.opsEvents.all(since, limit) as any[]).map((r) => ({
      id: r.id, ts: r.ts, kind: r.kind, title: r.title, detail: r.detail ? JSON.parse(r.detail) : null,
    }));
  }

  // ---------- leitura ----------

  securityEvents(since: number, limit: number): SecurityEvent[] {
    return (this.stmt.securityEvents.all(since, limit) as any[]).map((r) => ({
      id: r.id, ts: r.ts, source: r.source, kind: r.kind, deviceId: r.device_id, action: r.action,
      detail: r.detail ? JSON.parse(r.detail) : null,
    }));
  }

  securitySummary(since: number) {
    return (this.stmt.securitySummary.all(since) as any[]).map((r) => ({
      source: r.source as string, kind: r.kind as string, action: r.action as string, count: r.n as number, lastTs: r.last_ts as number,
    }));
  }

  /** Último resultado da IA do sensor (TinyML), por sensor. Fica só em memória. */
  readonly latestEdge = new Map<string, EdgeResult>();

  devices(): (Device & { latest: Reading | null; latestScore: Score | null; openAlert: Alert | null; edge: EdgeResult | null })[] {
    const now = Date.now();
    return (this.stmt.devices.all() as any[]).map((d) => {
      const lastSeen = d.last_seen as number | null;
      const stale = !lastSeen || now - lastSeen > config.staleAfterMs;
      return {
        id: d.id,
        status: d.status === 'online' && !stale ? 'online' : 'offline',
        lastSeen,
        firstSeen: d.first_seen,
        latest: this.mapReading(this.stmt.latestReading.get(d.id)),
        latestScore: this.mapScore(this.stmt.latestScore.get(d.id)),
        openAlert: this.mapAlert(this.stmt.openAlert.get(d.id)),
        edge: this.latestEdge.get(d.id) ?? null,
      };
    });
  }

  readings(deviceId: string, from: number, to: number, points: number) {
    const bucket = this.bucketMs(from, to, points);
    return (this.stmt.readingsBucketed.all(bucket, bucket, deviceId, from, to) as any[]).map((r) => ({
      ts: r.bucket_ts, temperature: r.temperature, humidity: r.humidity, pressure: r.pressure,
    }));
  }

  scores(deviceId: string, from: number, to: number, points: number) {
    const bucket = this.bucketMs(from, to, points);
    return (this.stmt.scoresBucketed.all(bucket, bucket, deviceId, from, to) as any[]).map((r) => ({
      ts: r.bucket_ts, score: r.score, threshold: r.threshold, isAnomaly: !!r.is_anomaly,
    }));
  }

  stats(deviceId: string, since: number) {
    return this.mapStats(this.stmt.stats.get(deviceId, since));
  }

  /** Mínimo, máximo e média num intervalo fechado (usado pelo assistente). */
  rangeStats(deviceId: string, from: number, to: number) {
    return this.mapStats(this.stmt.statsRange.get(deviceId, from, to));
  }

  private mapStats(row: unknown) {
    const r = row as any;
    const round = (v: number | null) => (v == null ? null : Math.round(v * 100) / 100);
    return {
      samples: r.n,
      temperature: { min: round(r.t_min), max: round(r.t_max), avg: round(r.t_avg) },
      humidity: { min: round(r.h_min), max: round(r.h_max), avg: round(r.h_avg) },
      pressure: { min: round(r.p_min), max: round(r.p_max), avg: round(r.p_avg) },
    };
  }

  alerts(deviceId: string | null, limit: number): Alert[] {
    return (this.stmt.alerts.all(deviceId, deviceId, limit) as any[]).map((a) => this.mapAlert(a)!);
  }

  exportRows(deviceId: string, from: number, to: number) {
    return this.stmt.exportRows.iterate(deviceId, from, to) as IterableIterator<{
      ts: number; temperature: number; humidity: number; pressure: number;
    }>;
  }

  counts() {
    return this.stmt.counts.get() as { readings: number; scores: number; alerts: number };
  }

  // ---------- auxiliares ----------

  /** Agrupa os pontos para o gráfico ter no máximo `points` pontos, qualquer que seja o período. */
  private bucketMs(from: number, to: number, points: number) {
    return Math.max(1000, Math.ceil((to - from) / Math.max(1, points)));
  }

  private cleanup() {
    const cutoff = Date.now() - config.retentionDays * 86_400_000;
    this.db.prepare(`DELETE FROM readings WHERE ts < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM scores WHERE ts < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM alerts WHERE start_ts < ? AND end_ts IS NOT NULL`).run(cutoff);
    this.db.prepare(`DELETE FROM security_events WHERE ts < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM ops_events WHERE ts < ?`).run(cutoff);
  }

  private mapReading(r: any): Reading | null {
    if (!r) return null;
    return { deviceId: r.device_id, ts: r.ts, temperature: r.temperature, humidity: r.humidity, pressure: r.pressure, rssi: r.rssi };
  }

  private mapScore(r: any): Score | null {
    if (!r) return null;
    return {
      deviceId: r.device_id, ts: r.ts, score: r.score, threshold: r.threshold, isAnomaly: !!r.is_anomaly,
      source: r.source, reason: r.reason, components: r.components ? JSON.parse(r.components) : {},
    };
  }

  private mapAlert(r: any): Alert | null {
    if (!r) return null;
    return {
      id: r.id, deviceId: r.device_id, startTs: r.start_ts, endTs: r.end_ts,
      reason: r.reason, source: r.source, maxScore: r.max_score,
    };
  }
}
