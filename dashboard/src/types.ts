export type Metric = 'temperature' | 'humidity' | 'pressure';

export interface Reading {
  edge?: EdgeResult;
  deviceId?: string;
  ts: number;
  temperature: number;
  humidity: number;
  pressure: number;
  rssi?: number | null;
}

export interface ScorePoint {
  ts: number;
  score: number | null;
  threshold: number;
  isAnomaly: boolean;
}

export interface LiveScore extends ScorePoint {
  deviceId: string;
  source: 'model' | 'sensor' | null;
  reason: string | null;
  components: Record<string, number>;
}

export interface Alert {
  id: number;
  deviceId: string;
  startTs: number;
  endTs: number | null;
  reason: string | null;
  source: string | null;
  maxScore: number | null;
}

export interface Device {
  id: string;
  status: 'online' | 'offline';
  lastSeen: number | null;
  latest: Reading | null;
  latestScore: LiveScore | null;
  openAlert: Alert | null;
  edge?: EdgeResult | null;
}

/** IA rodando no próprio ESP32 (TinyML) */
export interface EdgeResult {
  score: number;
  anomaly: boolean;
  worst: string | null;
  ts: number;
}

export interface Stats {
  hours: number;
  samples: number;
  temperature: { min: number | null; max: number | null; avg: number | null };
  humidity: { min: number | null; max: number | null; avg: number | null };
  pressure: { min: number | null; max: number | null; avg: number | null };
}

export interface InferenceStatus {
  online: boolean;
  modelVersion?: string;
  threshold?: number;
  modelBytes?: number;
  warmupSeconds?: number;
  source?: string;
}

export const METRICS: Record<Metric, { label: string; unit: string; decimals: number; color: string }> = {
  // Cores = slots categóricos 1-3 (ordem fixa, validada para daltonismo); ver styles.css
  temperature: { label: 'Temperatura', unit: '°C', decimals: 1, color: 'var(--series-1)' },
  humidity: { label: 'Umidade', unit: '%', decimals: 0, color: 'var(--series-2)' },
  pressure: { label: 'Pressão', unit: 'hPa', decimals: 1, color: 'var(--series-3)' },
};

export interface SecurityEvent {
  id: number;
  ts: number;
  source: 'signature' | 'ids';
  kind: string;
  deviceId: string | null;
  action: 'rejected' | 'allowed' | 'detected';
  detail: Record<string, unknown> | null;
}

export interface IdsStatus {
  online: boolean;
  state?: 'learning' | 'active';
  progress?: number;
  samples?: number;
  threshold?: number | null;
  score?: number | null;
  learnHours?: number;
}

export interface SecurityOverview {
  mode: 'off' | 'monitor' | 'enforce';
  devicesWithKey: string[];
  ids: IdsStatus | null;
  hours: number;
  summary: { source: string; kind: string; action: string; count: number; lastTs: number }[];
  events: SecurityEvent[];
}

export interface SentinelMetric {
  metric: string;
  label: string;
  unit: string;
  value: number | null;
  normal: [number, number] | null;
  z: number;
  state: 'ok' | 'warning' | 'critical' | 'learning' | 'unknown';
  etaSeconds: number | null;
}

export interface SentinelStatus {
  online: boolean;
  state?: 'learning' | 'active' | 'anomaly';
  progress?: number;
  learnHours?: number;
  score?: number | null;
  threshold?: number | null;
  prometheus?: boolean;
  ts?: number;
  metrics?: SentinelMetric[];
}

export interface OpsEvent {
  id: number;
  ts: number;
  kind: string;
  title: string;
  detail: { top?: { text: string }[]; hint?: string; etaSeconds?: number } | null;
}

export interface SystemOverview {
  sentinel: SentinelStatus | null;
  events: OpsEvent[];
}
