import { Reading, Score } from '../storage/types';

const DEVICE_ID = /^[a-zA-Z0-9_-]{1,32}$/;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function isValidDeviceId(id: string): boolean {
  return DEVICE_ID.test(id);
}

/** Valida a telemetria do ESP32. Retorna null se a mensagem for inválida. */
export function parseTelemetry(deviceId: string, raw: unknown, receivedAt: number): Reading | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const temperature = num(o.temperature);
  const humidity = num(o.humidity);
  const pressure = num(o.pressure);
  if (temperature == null || humidity == null || pressure == null) return null;
  const reading: Reading = { deviceId, ts: receivedAt, temperature, humidity, pressure, rssi: num(o.rssi) };
  const edgeScore = num(o.edgeScore);
  if (edgeScore != null && edgeScore >= 0 && typeof o.edgeAnomaly === 'boolean') {
    const worst = ['temperature', 'humidity', 'pressure'].includes(o.edgeWorst as string) ? (o.edgeWorst as string) : null;
    reading.edge = { score: edgeScore, anomaly: o.edgeAnomaly, worst, ts: receivedAt };
  }
  return reading;
}

/** Valida a saída do serviço de inferência. */
export function parseScore(deviceId: string, raw: unknown, receivedAt: number): Score | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const threshold = num(o.threshold);
  if (threshold == null || typeof o.isAnomaly !== 'boolean') return null;
  const source = o.source === 'model' || o.source === 'sensor' ? o.source : null;
  const components: Record<string, number> = {};
  if (o.components && typeof o.components === 'object') {
    for (const [k, v] of Object.entries(o.components)) {
      const n = num(v);
      if (n != null) components[k] = n;
    }
  }
  return {
    deviceId,
    ts: receivedAt,
    score: num(o.score),
    threshold,
    isAnomaly: o.isAnomaly,
    source,
    reason: typeof o.reason === 'string' ? o.reason.slice(0, 200) : null,
    components,
    modelVersion: typeof o.modelVersion === 'string' ? o.modelVersion : undefined,
    latencyMs: num(o.latencyMs) ?? undefined,
  };
}
