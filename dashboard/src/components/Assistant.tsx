import { useCallback, useEffect, useRef, useState } from 'react';
import { num } from '../format';

const QUICK = [
  'Por que deu o último alerta?',
  'Resumo das últimas 24 horas',
  'Está tudo normal agora?',
  'O que mudou na última hora?',
];

interface Status { enabled: boolean; available: boolean; model: string; modelReady: boolean; loaded?: boolean; busy: boolean }
interface Done {
  model: string; durationMs: number; firstTokenMs: number | null; tokens: number; tokensPerSecond: number | null;
  loadMs: number; promptTokens: number; prefillMs: number; generateMs: number; thinkingChars: number; coldStart: boolean;
}

const sec = (ms: number) => `${num(ms / 1000, ms < 10_000 ? 1 : 0)} s`;

/** Cronômetro enquanto o modelo trabalha: no Pi, uma resposta leva dezenas de segundos. */
function useElapsed(running: boolean) {
  const [t0, setT0] = useState(0);
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (!running) return;
    const start = Date.now();
    setT0(start); setNow(start);
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [running]);
  return running ? now - t0 : 0;
}

/** Lê um fluxo Server-Sent Events via fetch (o EventSource reconectaria sozinho e repetiria a pergunta). */
async function streamSSE(url: string, signal: AbortSignal, on: (event: string, data: any) => void) {
  const res = await fetch(url, { signal, headers: { Accept: 'text/event-stream' } });
  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message ?? `erro ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? 'message';
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (data) on(event, JSON.parse(data));
    }
  }
}

export function AssistantPanel({ deviceId, pending, onPendingUsed }: {
  deviceId: string | null; pending: string | null; onPendingUsed: () => void;
}) {
  const [status, setStatus] = useState<Status | null>(null);
  const [question, setQuestion] = useState('');
  const [asked, setAsked] = useState<string | null>(null);
  const [answer, setAnswer] = useState('');
  const [meta, setMeta] = useState<Done | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [phase, setPhase] = useState<string | null>(null);
  const elapsed = useElapsed(loading);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const load = () => fetch('/api/assistant/status').then((r) => r.json()).then(setStatus).catch(() => setStatus(null));
    load();
    const t = setInterval(load, 60_000);
    return () => { clearInterval(t); abortRef.current?.abort(); };
  }, []);

  const ask = useCallback(async (q: string) => {
    if (!deviceId || !q.trim()) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setAsked(q.trim()); setAnswer(''); setMeta(null); setError(null); setLoading(true); setQuestion('');
    setPhase(status && status.loaded === false ? 'Carregando o modelo na memória (só na primeira pergunta)…' : null);
    try {
      const url = `/api/assistant/ask?deviceId=${encodeURIComponent(deviceId)}&q=${encodeURIComponent(q.trim())}`;
      await streamSSE(url, ctrl.signal, (event, data) => {
        if (event === 'token') setAnswer((a) => a + data.text);
        else if (event === 'done') { setMeta(data); setStatus((st) => (st ? { ...st, loaded: true } : st)); }
        else if (event === 'status') setPhase(data.text);
        else if (event === 'error') setError(data.message);
      });
    } catch (e) {
      if (!ctrl.signal.aborted) setError((e as Error).message === 'Failed to fetch' ? 'Sem conexão com o servidor.' : (e as Error).message);
    } finally {
      if (abortRef.current === ctrl) setLoading(false);
    }
  }, [deviceId]);

  // Pergunta vinda de fora (botão "Explicar" de um incidente)
  useEffect(() => {
    if (pending) { ask(pending); onPendingUsed(); }
  }, [pending, ask, onPendingUsed]);

  if (status && (!status.enabled || !status.available || !status.modelReady)) {
    return (
      <div className="assistant">
        <p className="empty">
          {!status.enabled || !status.available
            ? 'Assistente desligado. Para ativar no Pi:'
            : `Falta baixar o modelo ${status.model}. No Pi, rode:`}
        </p>
        <code className="assistant-cmd">bash scripts/setup-assistant.sh</code>
      </div>
    );
  }

  return (
    <div className="assistant">
      <div className="quick">
        {QUICK.map((q) => (
          <button key={q} className="quick-btn" onClick={() => ask(q)} disabled={loading || !deviceId}>{q}</button>
        ))}
      </div>

      <div className="answer" aria-live="polite">
        {asked && <div className="answer-q">{asked}</div>}
        {loading && !answer && !error && (
          <div className="muted thinking">{phase ?? 'Lendo os dados no Raspberry Pi…'} {sec(elapsed)}</div>
        )}
        {answer && <div className="answer-text">{answer.trim()}</div>}
        {error && <div className="answer-error"><span aria-hidden>⚠</span> {error}</div>}
        {meta && (
          <div className="answer-meta muted" title="Onde o tempo foi gasto nesta resposta">
            {meta.model} · total {sec(meta.durationMs)}
            {meta.loadMs > 300 && <> · carregar modelo {sec(meta.loadMs)}</>}
            {' '}· ler {meta.promptTokens} tokens {sec(meta.prefillMs)}
            {' '}· escrever {meta.tokens} tokens {sec(meta.generateMs)}
            {meta.tokensPerSecond != null && <> ({num(meta.tokensPerSecond, 1)}/s)</>}
            {meta.thinkingChars > 0 && <> · ⚠ raciocínio escondido</>}
          </div>
        )}
        {!asked && <p className="empty">Pergunte sobre o ambiente. O modelo roda no próprio Pi e responde só com os dados do sensor selecionado.</p>}
      </div>

      <form className="ask-form" onSubmit={(e) => { e.preventDefault(); ask(question); }}>
        <input value={question} onChange={(e) => setQuestion(e.target.value)} maxLength={300}
          placeholder="Ex.: a temperatura subiu hoje à tarde?" aria-label="Pergunta para o assistente" disabled={loading} />
        {loading
          ? <button type="button" onClick={() => { abortRef.current?.abort(); setLoading(false); }}>Parar</button>
          : <button type="submit" disabled={!question.trim()}>Perguntar</button>}
      </form>
    </div>
  );
}
