import type { OpsEvent, SentinelMetric, SystemOverview } from '../types';
import { ago } from '../format';

const ICON: Record<string, string> = { pi_hot: '🌡️', pi_power: '🔌', disk_full: '💾', forecast: '📈', anomaly: '🧠', recovered: '✅', adapted: '🔄' };
const STATE = {
  ok: { text: 'normal', cls: 'st-ok' },
  warning: { text: 'atenção', cls: 'st-warn' },
  critical: { text: 'fora do normal', cls: 'st-crit' },
  learning: { text: 'aprendendo', cls: 'st-learn' },
  unknown: { text: 'sem dado', cls: 'st-unknown' },
} as const;

function num(v: number) {
  const a = Math.abs(v);
  return a >= 100 ? v.toFixed(0) : a >= 10 ? v.toFixed(1).replace('.', ',') : v.toFixed(2).replace('.', ',');
}

function eta(s: number) {
  if (s < 5400) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 172800) return `${(s / 3600).toFixed(1).replace('.', ',')} h`;
  return `${(s / 86400).toFixed(1).replace('.', ',')} dias`;
}

function MetricTile({ m }: { m: SentinelMetric }) {
  const st = STATE[m.state] ?? STATE.unknown;
  // posição do valor dentro de uma régua que vai um pouco além da faixa normal
  let pos: number | null = null;
  if (m.value != null && m.normal) {
    const [lo, hi] = m.normal;
    const span = Math.max(hi - lo, Math.abs(hi) * 0.1, 1e-6);
    pos = Math.min(1, Math.max(0, (m.value - (lo - span / 2)) / (span * 2)));
  }
  return (
    <div className={`sys-tile ${st.cls}`}>
      <div className="sys-label">{m.label}</div>
      <div className="sys-value">
        {m.value == null ? '–' : num(m.value)}
        <span className="unit">{m.unit}</span>
      </div>
      <div className="sys-meta">
        <span className={`pill ${st.cls}`}>{st.text}</span>
        {m.normal && <span className="muted">normal {num(m.normal[0])}–{num(m.normal[1])}</span>}
      </div>
      {pos != null && (
        <div className="sys-ruler" aria-hidden>
          <span className="sys-band" />
          <span className="sys-dot" style={{ left: `${pos * 100}%` }} />
        </div>
      )}
      {m.etaSeconds != null && <div className="sys-eta">📈 limite em ~{eta(m.etaSeconds)}</div>}
    </div>
  );
}

function EventItem({ e, now }: { e: OpsEvent; now: number }) {
  return (
    <li className={e.kind === 'recovered' || e.kind === 'adapted' ? 'alert' : 'alert alert-open'}>
      <span className="status-icon" aria-hidden>{ICON[e.kind] ?? '🩺'}</span>
      <div>
        <div className="alert-reason">{e.title}</div>
        <div className="muted">
          {ago(e.ts, now)}
          {e.detail?.top?.length ? ` · ${e.detail.top.map((t) => t.text).join(' · ')}` : ''}
          {e.detail?.hint ? ` · 💡 ${e.detail.hint}` : ''}
        </div>
      </div>
    </li>
  );
}

export function SystemPanel({ data, now }: { data: SystemOverview | null; now: number }) {
  if (!data) return <p className="empty">Carregando…</p>;
  const st = data.sentinel;
  const metrics = (st?.metrics ?? []).filter((m) => m.value != null || m.state !== 'unknown');
  return (
    <div className="security">
      <div className="sec-status">
        {!st?.online ? (
          <span className="badge badge-off">Sentinela fora do ar</span>
        ) : st.state === 'learning' ? (
          <>
            <span className="badge badge-warn">IA aprendendo o normal</span>
            <span className="progress" role="progressbar" aria-valuenow={Math.round((st.progress ?? 0) * 100)} aria-valuemin={0} aria-valuemax={100}>
              <span style={{ width: `${Math.round((st.progress ?? 0) * 100)}%` }} />
            </span>
            <span className="muted">{Math.round((st.progress ?? 0) * 100)}% de {st.learnHours ?? 24} h · limites do Pi já valem</span>
          </>
        ) : st.state === 'anomaly' ? (
          <span className="badge badge-off">Sistema fora do padrão</span>
        ) : (
          <span className="badge badge-good">Sistema normal</span>
        )}
        {st?.online && st.prometheus === false && <span className="muted">Prometheus desligado: só métricas do Pi</span>}
      </div>
      {metrics.length > 0 && (
        <div className="sys-grid">
          {metrics.map((m) => <MetricTile key={m.metric} m={m} />)}
        </div>
      )}
      {data.events.length === 0 ? (
        <p className="empty">Nenhum alerta do sistema nas últimas 24 h.</p>
      ) : (
        <ul className="alerts">{data.events.slice(0, 20).map((e) => <EventItem key={e.id} e={e} now={now} />)}</ul>
      )}
    </div>
  );
}
