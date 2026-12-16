// Benchmark do assistente, executado DENTRO do contêiner do backend (que enxerga o Ollama).
// Chamado por scripts/audit-assistant.sh. Usa o mesmo modelo, opções e prompt do backend.
import { createRequire } from 'node:module';

const DIST = process.env.BACKEND_DIST || '/app/dist';
const require = createRequire(`${DIST}/`);
const { SYSTEM_PROMPT } = require(`${DIST}/assistant/context.builder.js`);

const OLLAMA = (process.env.OLLAMA_URL || 'http://ollama:11434').replace(/\/$/, '');
const API = 'http://localhost:3000';
const MODEL = process.env.ASSISTANT_MODEL || 'qwen3.5:2b';
const KEEP = process.env.ASSISTANT_KEEP_ALIVE ?? '-1';
const options = {
  temperature: 0.2,
  num_ctx: Number(process.env.ASSISTANT_NUM_CTX ?? 2048),
  num_predict: Number(process.env.ASSISTANT_NUM_PREDICT ?? 220),
  ...(Number(process.env.ASSISTANT_NUM_THREAD ?? 0) ? { num_thread: Number(process.env.ASSISTANT_NUM_THREAD) } : {}),
};
const keep_alive = /^-?\d+$/.test(KEEP) ? Number(KEEP) : KEEP;

const s = (ns) => (ns ? ns / 1e9 : 0);
const tps = (n, ns) => (n && ns ? n / s(ns) : 0);
const f = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '-');

async function chat(label, messages, extra = {}) {
  const t0 = Date.now();
  const res = await fetch(`${OLLAMA}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, stream: false, think: false, keep_alive, options: { ...options, ...extra }, messages }),
    signal: AbortSignal.timeout(600_000),
  });
  const body = await res.json();
  if (!res.ok || body.error) throw new Error(body.error || `HTTP ${res.status}`);
  const r = {
    label,
    wallS: (Date.now() - t0) / 1000,
    loadS: s(body.load_duration),
    promptTokens: body.prompt_eval_count ?? 0,
    prefillS: s(body.prompt_eval_duration),
    prefillTps: tps(body.prompt_eval_count, body.prompt_eval_duration),
    genTokens: body.eval_count ?? 0,
    genS: s(body.eval_duration),
    genTps: tps(body.eval_count, body.eval_duration),
    thinkingChars: (body.message?.thinking ?? '').length,
    answerChars: (body.message?.content ?? '').length,
    answer: (body.message?.content ?? '').trim().slice(0, 160).replace(/\s+/g, ' '),
  };
  return r;
}

const devices = await (await fetch(`${API}/api/devices`)).json();
if (!devices.length) {
  console.log('Nenhum sensor cadastrado ainda: rode o simulador ou ligue o ESP32 e tente de novo.');
  process.exit(0);
}
const deviceId = devices[0].id;
const { context } = await (await fetch(`${API}/api/assistant/context?deviceId=${encodeURIComponent(deviceId)}`)).json();
const question = 'Por que deu o último alerta?';
const real = [
  { role: 'system', content: SYSTEM_PROMPT },
  { role: 'user', content: `DADOS:\n${context}\n\nPERGUNTA: ${question}` },
];

let ps = { models: [] };
try { ps = await (await fetch(`${OLLAMA}/api/ps`)).json(); } catch {}
const loadedBefore = (ps.models ?? []).some((m) => m.name === MODEL || m.model === MODEL);

console.log(`modelo=${MODEL} sensor=${deviceId} keep_alive=${KEEP} num_ctx=${options.num_ctx} num_predict=${options.num_predict} carregado_antes=${loadedBefore ? 'sim' : 'não'}`);
console.log(`tamanho do prompt: ${SYSTEM_PROMPT.length + context.length + question.length} caracteres`);

const runs = [];
runs.push(await chat('1. pergunta real (1ª vez)', real));
runs.push(await chat('2. mesma pergunta (cache)', real));
runs.push(await chat('3. prompt mínimo', [{ role: 'user', content: 'Diga apenas: ok' }], { num_predict: 8 }));

console.log('');
console.log('execução                    | total s | carregar s | leu tok | ler s | ler tok/s | escreveu tok | escrever s | escrever tok/s | raciocínio');
for (const r of runs) {
  console.log(
    `${r.label.padEnd(27)} | ${f(r.wallS).padStart(7)} | ${f(r.loadS).padStart(10)} | ${String(r.promptTokens).padStart(7)} | ${f(r.prefillS).padStart(5)} | ${f(r.prefillTps).padStart(9)} | ${String(r.genTokens).padStart(12)} | ${f(r.genS).padStart(10)} | ${f(r.genTps).padStart(14)} | ${r.thinkingChars ? r.thinkingChars + ' chars' : '0'}`,
  );
}
console.log('');
console.log(`resposta (início): "${runs[0].answer}"`);

// Resumo em JSON numa linha, para o diagnóstico do script shell
console.log('BENCH_JSON=' + JSON.stringify({ loadedBefore, runs }));
