import { METRICS, type Alert, type EdgeResult, type InferenceStatus, type LiveScore, type Metric, type Stats } from '../types';
import { duration, num } from '../format';

export function StatTile({ metric, value, stats }: { metric: Metric; value: number | null | undefined; stats: Stats | null }) {
  const m = METRICS[metric];
  const s = stats?.[metric];
  return (
    <section className="tile" aria-label={m.label}>
      <header className="tile-title">
        <span className="swatch" style={{ background: m.color }} aria-hidden />
        {m.label}
      </header>
      <div className="tile-value">
        {num(value, m.decimals)}
        <span className="tile-unit">{m.unit}</span>
      </div>
      <div className="tile-sub">
        24 h: mín {num(s?.min, m.decimals)} · máx {num(s?.max, m.decimals)}
      </div>
    </section>
  );
}

type AiState = 'offline' | 'warmup' | 'normal' | 'alert';

const LABEL: Record<string, string> = { temperature: 'temperatura', humidity: 'umidade', pressure: 'pressão' };

export function AiTile({ score, inference, openAlert, now, edge }: {
  score: LiveScore | null; inference: InferenceStatus | null; openAlert: Alert | null; now: number; edge?: EdgeResult | null;
}) {
  const edgeFresh = edge && now - edge.ts < 30_000 ? edge : null;
  const fresh = score && now - score.ts < 30_000;
  let state: AiState = 'normal';
  if (!inference?.online) state = 'offline';
  else if (openAlert || (fresh && score?.isAnomaly)) state = 'alert';
  else if (!fresh) state = 'warmup';

  // Status sempre com ícone + texto: a cor nunca carrega o significado sozinha.
  const view = {
    offline: { icon: '○', label: 'IA offline', cls: 'status-muted', sub: 'serviço de inferência não respondeu' },
    warmup: { icon: '◔', label: 'Aquecendo', cls: 'status-muted', sub: `coletando ${Math.round((inference?.warmupSeconds ?? 660) / 60)} min de referência` },
    normal: { icon: '✓', label: 'Normal', cls: 'status-good', sub: 'padrão dentro do esperado' },
    alert: { icon: '⚠', label: 'Anomalia', cls: 'status-critical', sub: openAlert?.reason ?? score?.reason ?? '' },
  }[state];

  const ratio = score?.score != null && score.threshold ? score.score / score.threshold : null;
  return (
    <section className={`tile tile-ai ${view.cls}`} aria-live="polite" aria-label="Detector de anomalias">
      <header className="tile-title">IA na borda<span className="hide-compact">&nbsp;· Raspberry Pi 5</span></header>
      <div className="tile-value tile-status">
        <span className="status-icon" aria-hidden>{view.icon}</span>
        {view.label}
      </div>
      <div className="tile-sub">
        {view.sub}
        {state === 'alert' && openAlert && <> · há {duration(now - openAlert.startTs)}</>}
        {state === 'normal' && ratio != null && <> · {num(ratio * 100, 0)}% do limiar</>}
      </div>
      {edgeFresh && (
        <div className={`tile-edge ${edgeFresh.anomaly ? 'edge-alert' : ''}`} title="O mesmo modelo rodando dentro do ESP32-C3">
          <span aria-hidden>{edgeFresh.anomaly ? '⚠' : '✓'}</span> no sensor:{' '}
          {edgeFresh.anomaly
            ? `anomalia${edgeFresh.worst ? ` (${LABEL[edgeFresh.worst] ?? edgeFresh.worst})` : ''}`
            : `normal · ${num(edgeFresh.score * 100, 0)}%`}
        </div>
      )}
    </section>
  );
}
