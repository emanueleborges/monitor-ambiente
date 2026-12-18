import type { SecurityEvent, SecurityOverview } from '../types';
import { ago, dayTime } from '../format';

/** Nome de cada tipo de evento (mesmo vocabulário do Telegram). */
const KIND: Record<string, { icon: string; title: string }> = {
  unknown_device: { icon: '❓', title: 'Sensor desconhecido' },
  missing_signature: { icon: '✍️', title: 'Mensagem sem assinatura' },
  bad_signature: { icon: '🚫', title: 'Assinatura inválida' },
  device_mismatch: { icon: '🎭', title: 'Sensor se passando por outro' },
  replay: { icon: '🔁', title: 'Mensagem repetida (replay)' },
  malformed: { icon: '🧩', title: 'Mensagem malformada' },
  brute_force: { icon: '🔑', title: 'Tentativas de senha' },
  connection_storm: { icon: '🌪️', title: 'Excesso de conexões' },
  flood: { icon: '🌊', title: 'Inundação de mensagens' },
  new_client: { icon: '🆕', title: 'Cliente novo no broker' },
  new_ip: { icon: '📍', title: 'IP novo no broker' },
  anomaly: { icon: '🧠', title: 'Tráfego fora do padrão (IA)' },
  adapted: { icon: '🔄', title: 'Novo padrão de tráfego aprendido' },
};
const kindOf = (k: string) => KIND[k] ?? { icon: '🛡️', title: k };

const MODE = {
  enforce: { label: 'Assinatura exigida', cls: 'badge-good', hint: 'leituras sem assinatura válida são descartadas' },
  monitor: { label: 'Modo monitor', cls: 'badge-warn', hint: 'aceita tudo, mas registra o que seria descartado' },
  off: { label: 'Assinatura desligada', cls: 'badge-off', hint: 'rode scripts/setup-mqtt-security.sh para proteger o broker' },
} as const;

function detailText(e: SecurityEvent): string {
  const d = e.detail ?? {};
  const parts = [
    d.ip ? `IP ${d.ip}` : '',
    d.username ? `usuário ${d.username}` : '',
    typeof d.count === 'number' ? `${d.count}/min` : '',
    Array.isArray(d.top) && d.top.length ? `fora do normal: ${(d.top as string[]).join(', ')}` : '',
  ].filter(Boolean);
  return parts.join(' · ');
}

/** Junta eventos seguidos iguais (mesmo tipo, sensor e ação): 60 rejeições viram uma linha "×60". */
function group(events: SecurityEvent[]) {
  // Agrupa por tipo + sensor + ação dentro de 10 min, mesmo intercalados (sala, quarto, sala, quarto...).
  const out: { e: SecurityEvent; n: number; first: number }[] = [];
  const open = new Map<string, { e: SecurityEvent; n: number; first: number }>();
  for (const e of events) {
    const key = `${e.kind}|${e.deviceId ?? ''}|${e.action}`;
    const g = open.get(key);
    if (g && g.first - e.ts < 600_000) {
      g.n += 1;
      g.first = e.ts;
    } else {
      const ng = { e, n: 1, first: e.ts };
      open.set(key, ng);
      out.push(ng);
    }
  }
  return out;
}

export function SecurityPanel({ data, now }: { data: SecurityOverview | null; now: number }) {
  if (!data) return <p className="empty">Carregando…</p>;
  const mode = MODE[data.mode];
  const ids = data.ids;
  const total = data.summary.reduce((s, r) => s + r.count, 0);

  return (
    <div className="security">
      <div className="sec-status">
        <span className={`badge ${mode.cls}`} title={mode.hint}>{mode.label}</span>
        <span className="muted">{data.devicesWithKey.length ? `chaves: ${data.devicesWithKey.join(', ')}` : mode.hint}</span>
      </div>
      <div className="sec-status">
        {!ids?.online ? (
          <span className="badge badge-off">IDS fora do ar</span>
        ) : ids.state === 'learning' ? (
          <>
            <span className="badge badge-warn">IDS aprendendo</span>
            <span className="progress" role="progressbar" aria-valuenow={Math.round((ids.progress ?? 0) * 100)} aria-valuemin={0} aria-valuemax={100}>
              <span style={{ width: `${Math.round((ids.progress ?? 0) * 100)}%` }} />
            </span>
            <span className="muted">{Math.round((ids.progress ?? 0) * 100)}% do tráfego normal ({ids.learnHours ?? 24} h)</span>
          </>
        ) : (
          <>
            <span className="badge badge-good">IDS ativo</span>
            <span className="muted">
              pontuação {ids.score?.toFixed(2) ?? '–'} · limiar {ids.threshold?.toFixed(2) ?? '–'}
            </span>
          </>
        )}
      </div>

      {total === 0 ? (
        <p className="empty">Nenhum evento de segurança nas últimas 24 h.</p>
      ) : (
        <>
          <div className="sec-summary">
            {data.summary.slice(0, 6).map((r) => (
              <div key={`${r.source}-${r.kind}-${r.action}`} className="sec-count" title={`último ${dayTime(r.lastTs)}`}>
                <span aria-hidden>{kindOf(r.kind).icon}</span>
                <b>{r.count}</b>
                <span className="muted">{kindOf(r.kind).title}{r.action === 'allowed' ? ' (aceitas)' : ''}</span>
              </div>
            ))}
          </div>
          <ul className="alerts sec-events">
            {group(data.events).slice(0, 30).map(({ e, n, first }) => (
              <li key={e.id} className={e.action === 'allowed' || e.kind === 'adapted' ? 'alert' : 'alert alert-open'}>
                <span className="status-icon" aria-hidden>{kindOf(e.kind).icon}</span>
                <div>
                  <div className="alert-reason">
                    {kindOf(e.kind).title}{e.deviceId ? ` · ${e.deviceId}` : ''}
                    {n > 1 && <span className="repeat"> ×{n}</span>}
                  </div>
                  <div className="muted">
                    {n > 1 && ago(first, now) !== ago(e.ts, now) ? `${ago(first, now)} até ${ago(e.ts, now)}` : ago(e.ts, now)} · {e.source === 'ids' ? 'IDS' : e.action === 'allowed' ? 'aceita (monitor)' : 'descartada'}
                    {detailText(e) && ` · ${detailText(e)}`}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
