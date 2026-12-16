import type { Alert, Reading } from '../types';
import { dayTime, duration, hhmmss, num } from '../format';

export function AlertsList({ alerts, now, onExplain }: { alerts: Alert[]; now: number; onExplain?: (a: Alert) => void }) {
  if (!alerts.length) {
    return <p className="empty">Nenhum incidente registrado. A IA avisa aqui quando o padrão do ambiente fugir do normal.</p>;
  }
  return (
    <ul className="alerts">
      {alerts.slice(0, 30).map((a) => {
        const open = a.endTs == null;
        return (
          <li key={a.id} className={open ? 'alert alert-open' : 'alert'}>
            <span className="status-icon" aria-hidden>{open ? '⚠' : '✓'}</span>
            <div>
              <div className="alert-reason">{a.reason ?? 'anomalia'}</div>
              <div className="muted">
                {dayTime(a.startTs)} · {open ? `em andamento há ${duration(now - a.startTs)}` : `durou ${duration(a.endTs! - a.startTs)}`}
                {a.source === 'sensor' && ' · falha de sensor'}
              </div>
            </div>
            {onExplain && <button className="explain-btn" onClick={() => onExplain(a)}>Explicar</button>}
          </li>
        );
      })}
    </ul>
  );
}

/** Visão em tabela: alternativa acessível aos gráficos. */
export function DataTable({ readings }: { readings: Reading[] }) {
  const rows = readings.slice(-40).reverse();
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr><th>Horário</th><th>Temperatura (°C)</th><th>Umidade (%)</th><th>Pressão (hPa)</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.ts}>
              <td>{hhmmss(r.ts)}</td><td>{num(r.temperature, 2)}</td><td>{num(r.humidity, 1)}</td><td>{num(r.pressure, 2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
