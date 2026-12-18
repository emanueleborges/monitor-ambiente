import { useCallback, useEffect, useMemo, useState } from 'react';
import { useDevices, useSecurity, useSeries, useSystem } from './api';
import { AiTile, StatTile } from './components/Tiles';
import { MetricChart, ScoreChart } from './components/Charts';
import { AlertsList, DataTable } from './components/Lists';
import { AssistantPanel } from './components/Assistant';
import { SecurityPanel } from './components/Security';
import { SystemPanel } from './components/System';
import { ago, dayTime } from './format';
import type { Alert, Metric } from './types';

const RANGES = [
  { label: '15 min', ms: 15 * 60_000 },
  { label: '1 h', ms: 60 * 60_000 },
  { label: '6 h', ms: 6 * 3_600_000 },
  { label: '24 h', ms: 24 * 3_600_000 },
];

type Tab = Metric | 'score' | 'alerts' | 'assistant' | 'security' | 'system' | 'table';
type SideTab = 'alerts' | 'assistant' | 'security' | 'system';
const TABS: { id: Tab; label: string }[] = [
  { id: 'temperature', label: 'Temp.' },
  { id: 'humidity', label: 'Umid.' },
  { id: 'pressure', label: 'Pressão' },
  { id: 'score', label: 'IA' },
  { id: 'alerts', label: 'Incidentes' },
  { id: 'assistant', label: 'Assistente' },
  { id: 'security', label: 'Segurança' },
  { id: 'system', label: 'Sistema' },
  { id: 'table', label: 'Tabela' },
];

/** Tela pequena (a de 7" do Pi tem 800x480): um painel por vez, com abas grandes para o toque. */
function useCompact() {
  const q = '(max-width: 900px), (max-height: 560px)';
  const [compact, setCompact] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const mq = window.matchMedia(q);
    const on = () => setCompact(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return compact;
}

function useNow(ms = 5000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export default function App() {
  const { devices, inference, connected } = useDevices();
  const [deviceId, setDeviceId] = useState<string | null>(() => localStorageGet('envmon.device'));
  const [rangeMs, setRangeMs] = useState(() => Number(localStorageGet('envmon.range')) || RANGES[1].ms);
  // Link do Telegram (…/#seguranca) abre direto na aba de segurança.
  const hash = typeof location === 'undefined' ? '' : location.hash;
  const fromHash = hash === '#seguranca' ? 'security' : hash === '#sistema' ? 'system' : null;
  const [tab, setTab] = useState<Tab>(fromHash ?? 'temperature');
  const [showTable, setShowTable] = useState(false);
  const [sideTab, setSideTab] = useState<SideTab>(fromHash ?? 'alerts');
  const security = useSecurity();
  const system = useSystem();
  const systemIssue = system?.sentinel?.online && (system.sentinel.state === 'anomaly' || (system.sentinel.metrics ?? []).some((m) => m.state === 'critical'));
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const compact = useCompact();
  const now = useNow();

  // Seleciona o primeiro dispositivo se nenhum estiver escolhido (ou se o salvo sumiu).
  useEffect(() => {
    if (devices.length && (!deviceId || !devices.some((d) => d.id === deviceId))) setDeviceId(devices[0].id);
  }, [devices, deviceId]);
  useEffect(() => { if (deviceId) localStorageSet('envmon.device', deviceId); }, [deviceId]);
  useEffect(() => { localStorageSet('envmon.range', String(rangeMs)); }, [rangeMs]);

  const device = devices.find((d) => d.id === deviceId) ?? null;
  const { readings, scores, alerts, stats } = useSeries(deviceId, rangeMs);
  const from = now - rangeMs;
  const threshold = device?.latestScore?.threshold ?? inference?.threshold ?? null;
  const visibleAlerts = useMemo(() => alerts.filter((a) => (a.endTs ?? now) >= from), [alerts, from, now]);

  const explain = (a: Alert) => {
    setPendingQuestion(`Explique o incidente de ${dayTime(a.startTs)} (${a.reason ?? 'anomalia'}).`);
    setTab('assistant');
    setSideTab('assistant');
  };
  const clearPending = useCallback(() => setPendingQuestion(null), []);
  // Eventos de segurança na última hora (contador na aba)
  const recentSecurity = security?.events.filter((e) => now - e.ts < 3_600_000 && e.action !== 'allowed').length ?? 0;

  const panels: Record<Tab, React.ReactNode> = {
    temperature: <MetricChart metric="temperature" data={readings} alerts={visibleAlerts} from={from} now={now} />,
    humidity: <MetricChart metric="humidity" data={readings} alerts={visibleAlerts} from={from} now={now} />,
    pressure: <MetricChart metric="pressure" data={readings} alerts={visibleAlerts} from={from} now={now} />,
    score: <ScoreChart data={scores} threshold={threshold} alerts={visibleAlerts} from={from} now={now} />,
    alerts: <AlertsList alerts={alerts} now={now} onExplain={explain} />,
    assistant: <AssistantPanel deviceId={deviceId} pending={pendingQuestion} onPendingUsed={clearPending} />,
    security: <SecurityPanel data={security} now={now} />,
    system: <SystemPanel data={system} now={now} />,
    table: <DataTable readings={readings} />,
  };

  return (
    <div className={compact ? 'app compact' : 'app'}>
      <header className="topbar">
        <div className="brand">EnvMon <span className="brand-ai">AI</span></div>
        <nav className="devices" aria-label="Sensores">
          {devices.map((d) => (
            <button key={d.id} className={d.id === deviceId ? 'chip active' : 'chip'} onClick={() => setDeviceId(d.id)}
              title={`última leitura ${ago(d.lastSeen, now)}`}>
              <span className={`dot ${d.status === 'online' ? 'dot-on' : 'dot-off'}`} aria-hidden />
              {d.id}
              {d.openAlert && <span className="chip-alert" aria-label="em alerta">⚠</span>}
            </button>
          ))}
        </nav>
        <div className="seg" role="group" aria-label="Período">
          {RANGES.map((r) => (
            <button key={r.ms} className={r.ms === rangeMs ? 'active' : ''} onClick={() => setRangeMs(r.ms)}>{r.label}</button>
          ))}
        </div>
        <div className="conn" title={connected ? 'recebendo dados ao vivo' : 'sem conexão com o servidor'}>
          <span className={`dot ${connected ? 'dot-on' : 'dot-off'}`} aria-hidden /> {connected ? 'ao vivo' : 'offline'}
        </div>
        <button className="icon-btn" onClick={toggleFullscreen} aria-label="Tela cheia" title="Tela cheia">⛶</button>
      </header>

      {!devices.length ? (
        <main className="empty-state">
          {connected ? (
            <>
              <h1>Nenhum sensor conectado ainda</h1>
              <p>Ligue o ESP32-C3 ou rode o simulador no Pi:</p>
              <code>docker compose --profile demo up -d simulator</code>
            </>
          ) : (
            <>
              <h1>Sem conexão com o backend</h1>
              <p>O painel abriu, mas a API não responde. No Pi:</p>
              <code>docker compose ps &amp;&amp; docker compose restart backend dashboard</code>
            </>
          )}
          {/* A saúde do sistema continua visível: é justamente quando os sensores somem que ela ajuda. */}
          {system?.sentinel?.online && (
            <section className="panel empty-system">
              <SystemPanel data={system} now={now} />
            </section>
          )}
        </main>
      ) : (
        <>
          <section className="tiles">
            <StatTile metric="temperature" value={device?.latest?.temperature} stats={stats} />
            <StatTile metric="humidity" value={device?.latest?.humidity} stats={stats} />
            <StatTile metric="pressure" value={device?.latest?.pressure} stats={stats} />
            <AiTile score={device?.latestScore ?? null} inference={inference} openAlert={device?.openAlert ?? null} now={now} edge={device?.edge} />
          </section>

          {compact ? (
            <main className="content-compact">
              <nav className="tabs" role="tablist">
                {TABS.map((t) => (
                  <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>
                    {t.label}
                  </button>
                ))}
              </nav>
              <div className="panel">{panels[tab]}</div>
            </main>
          ) : (
            <main className="content">
              <div className="charts-head">
                <span className="muted">{readings.length} pontos · incidentes em destaque nos gráficos</span>
                <button className="link-btn" onClick={() => setShowTable((v) => !v)}>{showTable ? 'Ver gráficos' : 'Ver tabela'}</button>
              </div>
              <div className="charts">
                {showTable ? <div className="span-all">{panels.table}</div> : (
                  <>{panels.temperature}{panels.humidity}{panels.pressure}{panels.score}</>
                )}
              </div>
              <aside className="side">
                <div className="side-tabs" role="tablist">
                  <button role="tab" aria-selected={sideTab === 'alerts'} className={sideTab === 'alerts' ? 'active' : ''} onClick={() => setSideTab('alerts')}>Incidentes</button>
                  <button role="tab" aria-selected={sideTab === 'assistant'} className={sideTab === 'assistant' ? 'active' : ''} onClick={() => setSideTab('assistant')}>Assistente</button>
                  <button role="tab" aria-selected={sideTab === 'security'} className={sideTab === 'security' ? 'active' : ''} onClick={() => setSideTab('security')}>
                    Segurança{recentSecurity > 0 && <span className="tab-count">{recentSecurity}</span>}
                  </button>
                  <button role="tab" aria-selected={sideTab === 'system'} className={sideTab === 'system' ? 'active' : ''} onClick={() => setSideTab('system')}>
                    Sistema{systemIssue && <span className="tab-count" aria-label="atenção">!</span>}
                  </button>
                </div>
                {panels[sideTab]}
                {inference?.modelVersion && (
                  <p className="model-info muted" title={inference.source}>
                    Modelo {inference.modelVersion} · {modelOrigin(inference.source)} · {Math.round((inference.modelBytes ?? 0) / 1024)} KB int8 · LiteRT
                  </p>
                )}
              </aside>
            </main>
          )}
        </>
      )}
    </div>
  );
}

/** De onde veio o modelo ativo, em português. */
function modelOrigin(source?: string): string {
  if (!source) return 'origem desconhecida';
  if (source.startsWith('auto:')) {
    const days = source.split(':')[2];
    return `retreinado no Pi com ${days?.replace('d', ' dias').replace('.', ',') ?? 'os seus'} de dados`;
  }
  if (source.startsWith('csv:')) return 'treinado com os seus dados';
  return 'dados sintéticos';
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else document.documentElement.requestFullscreen().catch(() => {});
}

// localStorage pode falhar (modo privado, quiosque); nesse caso o painel só não lembra a escolha.
function localStorageGet(k: string): string | null {
  try { return localStorage.getItem(k); } catch { return null; }
}
function localStorageSet(k: string, v: string) {
  try { localStorage.setItem(k, v); } catch { /* ignora */ }
}
