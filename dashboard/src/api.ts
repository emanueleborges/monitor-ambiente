import { useCallback, useEffect, useRef, useState } from 'react';
import { io, Socket } from 'socket.io-client';
import type { Alert, Device, IdsStatus, InferenceStatus, LiveScore, OpsEvent, Reading, ScorePoint, SecurityEvent, SecurityOverview, SentinelStatus, Stats, SystemOverview } from './types';

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${res.status} em ${path}`);
  return res.json() as Promise<T>;
}

let socket: Socket | null = null;
function getSocket(): Socket {
  socket ??= io({ transports: ['websocket', 'polling'] });
  return socket;
}

/** Lista de dispositivos + status do serviço de IA + estado da conexão em tempo real. */
export function useDevices() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [inference, setInference] = useState<InferenceStatus | null>(null);
  const [connected, setConnected] = useState(false);
  const known = useRef(new Set<string>());
  useEffect(() => { known.current = new Set(devices.map((d) => d.id)); }, [devices]);

  const refresh = useCallback(() => {
    get<Device[]>('/api/devices').then(setDevices).catch(() => {});
    get<{ inference: InferenceStatus | null }>('/api/health').then((h) => setInference(h.inference)).catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
    const s = getSocket();
    const onConnect = () => { setConnected(true); refresh(); };
    const onDisconnect = () => setConnected(false);
    // Dispositivo novo aparecendo? Recarrega a lista; senão, só atualiza o que mudou.
    const onDevice = (d: { id: string; status: Device['status'] }) => {
      if (!known.current.has(d.id)) return refresh();
      setDevices((list) => list.map((x) => (x.id === d.id ? { ...x, status: d.status } : x)));
    };
    const onReading = (r: Reading) => {
      if (!r.deviceId || !known.current.has(r.deviceId)) return refresh();
      setDevices((list) => list.map((x) => (x.id === r.deviceId ? { ...x, status: 'online', latest: r, lastSeen: r.ts, edge: r.edge ?? x.edge } : x)));
    };
    const onScore = (sc: LiveScore) =>
      setDevices((list) => list.map((x) => (x.id === sc.deviceId ? { ...x, latestScore: sc } : x)));
    s.on('connect', onConnect);
    s.on('disconnect', onDisconnect);
    s.on('device', onDevice);
    s.on('reading', onReading);
    s.on('score', onScore);
    s.on('alert', refresh);
    s.on('inference', setInference);
    if (s.connected) setConnected(true);
    const t = setInterval(refresh, 30_000);
    return () => {
      clearInterval(t);
      s.off('connect', onConnect); s.off('disconnect', onDisconnect); s.off('device', onDevice);
      s.off('reading', onReading); s.off('score', onScore); s.off('alert', refresh); s.off('inference', setInference);
    };
  }, [refresh]);

  return { devices, inference, connected };
}

const LIVE_RANGE_MS = 60 * 60 * 1000; // até 1 h, os pontos chegam ao vivo pelo socket

/** Série temporal, pontuações, incidentes e estatísticas de um dispositivo no período escolhido. */
export function useSeries(deviceId: string | null, rangeMs: number) {
  const [readings, setReadings] = useState<Reading[]>([]);
  const [scores, setScores] = useState<ScorePoint[]>([]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(false);
  const live = rangeMs <= LIVE_RANGE_MS;
  const req = useRef(0);

  const load = useCallback(async () => {
    if (!deviceId) return;
    const id = ++req.current;
    const to = Date.now();
    const from = to - rangeMs;
    const q = `deviceId=${encodeURIComponent(deviceId)}&from=${from}&to=${to}&points=${live ? 720 : 500}`;
    setLoading(true);
    try {
      const [r, s, a, st] = await Promise.all([
        get<Reading[]>(`/api/readings?${q}`),
        get<ScorePoint[]>(`/api/scores?${q}`),
        get<Alert[]>(`/api/alerts?deviceId=${encodeURIComponent(deviceId)}&limit=100`),
        get<Stats>(`/api/stats?deviceId=${encodeURIComponent(deviceId)}&hours=24`),
      ]);
      if (id !== req.current) return; // resposta de uma consulta antiga
      setReadings(r); setScores(s); setAlerts(a); setStats(st);
    } finally {
      if (id === req.current) setLoading(false);
    }
  }, [deviceId, rangeMs, live]);

  useEffect(() => {
    load().catch(() => {});
    const s = getSocket();
    const cut = () => Date.now() - rangeMs;
    const onReading = (r: Reading) => {
      if (!live || r.deviceId !== deviceId) return;
      setReadings((list) => [...list.filter((p) => p.ts >= cut()), r]);
    };
    const onScore = (sc: LiveScore) => {
      if (!live || sc.deviceId !== deviceId) return;
      setScores((list) => [...list.filter((p) => p.ts >= cut()), sc]);
    };
    const onAlert = (a: Alert) => {
      if (a.deviceId === deviceId) load().catch(() => {});
    };
    s.on('reading', onReading);
    s.on('score', onScore);
    s.on('alert', onAlert);
    const t = setInterval(() => load().catch(() => {}), live ? 120_000 : 30_000);
    return () => { clearInterval(t); s.off('reading', onReading); s.off('score', onScore); s.off('alert', onAlert); };
  }, [deviceId, rangeMs, live, load]);

  return { readings, scores, alerts, stats, loading, reload: load };
}

/** Segurança: modo da assinatura, estado do IDS e eventos das últimas 24 h (ao vivo pelo socket). */
export function useSecurity() {
  const [data, setData] = useState<SecurityOverview | null>(null);
  const refresh = useCallback(() => {
    get<SecurityOverview>('/api/security?hours=24').then(setData).catch(() => {});
  }, []);
  useEffect(() => {
    refresh();
    const s = getSocket();
    const onEvent = (e: SecurityEvent) =>
      setData((d) => (d ? { ...d, events: [e, ...d.events.filter((x) => x.id !== e.id)].slice(0, 100) } : d));
    const onIds = (ids: IdsStatus) => setData((d) => (d ? { ...d, ids } : d));
    const timer = setInterval(refresh, 60_000); // resumo (contagens) a cada minuto
    s.on('security', onEvent);
    s.on('ids', onIds);
    return () => {
      clearInterval(timer);
      s.off('security', onEvent);
      s.off('ids', onIds);
    };
  }, [refresh]);
  return data;
}

/** Saúde do sistema vista pela sentinela (IA), ao vivo pelo socket. */
export function useSystem() {
  const [data, setData] = useState<SystemOverview | null>(null);
  useEffect(() => {
    get<SystemOverview>('/api/system?hours=24').then(setData).catch(() => {});
    const s = getSocket();
    const onStatus = (sentinel: SentinelStatus) => setData((d) => ({ events: d?.events ?? [], sentinel }));
    const onEvent = (e: OpsEvent) => setData((d) => ({ sentinel: d?.sentinel ?? null, events: [e, ...(d?.events ?? [])].slice(0, 50) }));
    s.on('sentinel', onStatus);
    s.on('ops', onEvent);
    return () => {
      s.off('sentinel', onStatus);
      s.off('ops', onEvent);
    };
  }, []);
  return data;
}
