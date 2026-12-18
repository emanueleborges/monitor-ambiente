export interface Reading {
  deviceId: string;
  ts: number; // epoch ms (hora de chegada no servidor)
  temperature: number;
  humidity: number;
  pressure: number;
  rssi?: number | null;
  /** IA rodando no próprio ESP32 (TinyML); só em memória, não vai para o banco */
  edge?: EdgeResult;
}

export interface EdgeResult {
  score: number;       // erro / limiar (>= 1 = acima)
  anomaly: boolean;    // janelas seguidas acima do limiar, decidido no sensor
  worst: string | null;
  ts: number;
}

export interface Score {
  deviceId: string;
  ts: number;
  score: number | null;
  threshold: number;
  isAnomaly: boolean;
  source: 'model' | 'sensor' | null;
  reason: string | null;
  components: Record<string, number>;
  modelVersion?: string;
  latencyMs?: number;
}

/** Um incidente: período contínuo em que o detector ficou em alerta. */
export interface Alert {
  id: number;
  deviceId: string;
  startTs: number;
  endTs: number | null; // null = ainda em andamento
  reason: string | null;
  source: string | null;
  maxScore: number | null;
}

export interface Device {
  id: string;
  status: 'online' | 'offline';
  lastSeen: number | null;
  firstSeen: number;
}

/** Evento de segurança: mensagem rejeitada na verificação de assinatura ou detecção do IDS. */
export interface SecurityEvent {
  id: number;
  ts: number;
  source: 'signature' | 'ids';
  /** unknown_device | missing_signature | bad_signature | replay | device_mismatch | brute_force | flood | ... */
  kind: string;
  deviceId: string | null;
  /** rejected (descartada) | allowed (modo monitor) | detected (IDS) */
  action: 'rejected' | 'allowed' | 'detected';
  detail: Record<string, unknown> | null;
}

/** Alerta da sentinela (observabilidade com IA): saúde do Pi e dos serviços. */
export interface OpsEvent {
  id: number;
  ts: number;
  /** pi_hot | pi_power | disk_full | forecast | anomaly | recovered */
  kind: string;
  title: string;
  detail: Record<string, unknown> | null;
}
