import { useEffect, useRef, useState } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { METRICS, type Alert, type Metric, type Reading, type ScorePoint } from '../types';
import { hhmm, hhmmss, num } from '../format';

/**
 * Gráficos com uPlot: desenha em <canvas>, sem um nó SVG por ponto. Com 24 h de dados, a tela de 7"
 * (Chromium no Pi) atualiza sem engasgar e o pacote do painel fica bem menor.
 */

/** Resolve "var(--x)" para a cor concreta (o canvas não entende variáveis CSS). */
function color(value: string, fallback = '#888'): string {
  const m = /^var\((--[\w-]+)\)$/.exec(value.trim());
  if (!m) return value;
  return getComputedStyle(document.documentElement).getPropertyValue(m[1]).trim() || fallback;
}

/** Na escala log, só as décadas (0,1 · 1 · 10 · 100...): linhas intermediárias viram ruído. */
function decades(min: number, max: number): number[] {
  const out: number[] = [];
  for (let e = Math.floor(Math.log10(min)); e <= Math.ceil(Math.log10(max)); e++) {
    const v = 10 ** e;
    if (v >= min * 0.999 && v <= max * 1.001) out.push(v);
  }
  return out;
}

/** Casas decimais pelo passo entre as marcas: faixa estreita (72,6–73,4 %) ganha a casa que faltava. */
function decimalsFor(step: number, min: number): number {
  return Math.max(min, step > 0 ? Math.min(3, Math.ceil(-Math.log10(step) - 1e-9)) : min);
}

/** Recria os gráficos quando o sistema troca entre tema claro e escuro. */
function useColorScheme(): string {
  const [scheme, setScheme] = useState(() => (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
  useEffect(() => {
    const mq = matchMedia('(prefers-color-scheme: light)');
    const on = () => setScheme(mq.matches ? 'light' : 'dark');
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return scheme;
}

interface TimeChartProps {
  ts: number[];
  values: (number | null)[];
  stroke: string;
  width: number;
  from: number;
  now: number;
  alerts: Alert[];
  decimals: number;
  unit: string;
  name: string;
  log?: boolean;
  threshold?: number | null;
  tickDecimals: number;
}

function TimeChart(p: TimeChartProps) {
  const box = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const live = useRef(p); // os hooks do uPlot leem sempre as props mais recentes
  live.current = p;
  const scheme = useColorScheme();

  // Cria o gráfico (só quando muda o tipo de escala ou o tema)
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ink2 = color('var(--ink-2)');
    const grid = color('var(--grid)');
    const font = `11px ${getComputedStyle(document.body).fontFamily}`;
    const critical = color('var(--status-critical)', '#d03b3b');

    const drawBands = (u: uPlot) => {
      const { alerts, from, now } = live.current;
      const { ctx, bbox } = u;
      ctx.save();
      ctx.fillStyle = critical;
      ctx.globalAlpha = 0.14;
      for (const a of alerts) {
        const end = a.endTs ?? now;
        if (end < from) continue;
        const x0 = u.valToPos(Math.max(a.startTs, from), 'x', true);
        const x1 = u.valToPos(Math.min(end, now), 'x', true);
        if (x1 > x0) ctx.fillRect(x0, bbox.top, Math.max(x1 - x0, 2), bbox.height);
      }
      ctx.restore();
    };
    const drawThreshold = (u: uPlot) => {
      const t = live.current.threshold;
      if (t == null || !(t > 0)) return;
      const { ctx, bbox } = u;
      const y = u.valToPos(t, 'y', true);
      if (y < bbox.top || y > bbox.top + bbox.height) return;
      ctx.save();
      ctx.strokeStyle = critical;
      ctx.lineWidth = 1.5 * devicePixelRatio;
      ctx.setLineDash([5 * devicePixelRatio, 4 * devicePixelRatio]);
      ctx.beginPath();
      ctx.moveTo(bbox.left, y);
      ctx.lineTo(bbox.left + bbox.width, y);
      ctx.stroke();
      ctx.restore();
    };
    const moveTip = (u: uPlot) => {
      const t = tip.current;
      const i = u.cursor.idx;
      const v = i == null ? null : (u.data[1][i] as number | null);
      // sem ponto perto do cursor (trecho sem dados): não mostra o valor de outro horário
      const far = i != null && u.cursor.left != null &&
        Math.abs((u.data[0][i] as number) - u.posToVal(u.cursor.left, 'x')) > (live.current.now - live.current.from) / 40;
      if (!t || i == null || v == null || far) {
        if (t) t.style.display = 'none';
        return;
      }
      const { decimals, unit, name } = live.current;
      t.innerHTML = `<div class="chart-tip-time">${hhmmss(u.data[0][i] as number)}</div>
        <div><strong>${num(v, decimals)}</strong> ${unit} <span class="muted">${name}</span></div>`;
      t.style.display = 'block';
      const left = u.cursor.left ?? 0;
      const flip = left > u.over.clientWidth - 140;
      t.style.left = `${left + (flip ? -12 : 12)}px`;
      t.style.transform = flip ? 'translateX(-100%)' : 'none';
      t.style.top = `${Math.max(0, (u.cursor.top ?? 0) - 40)}px`;
    };

    const opts: uPlot.Options = {
      width: el.clientWidth || 300,
      height: el.clientHeight || 160,
      ms: 1, // timestamps em milissegundos
      legend: { show: false },
      padding: [8, 22, 0, 0], // folga à direita para o último horário do eixo não ser cortado
      cursor: { points: { size: 8, width: 2, fill: color(live.current.stroke) }, drag: { x: false, y: false } },
      scales: {
        x: { time: true, range: () => [live.current.from, live.current.now] },
        y: live.current.log
          ? {
              distr: 3,
              log: 10,
              range: (_u, _min, max) => [0.05, Math.max(max || 1, (live.current.threshold ?? 0) * 1.5, 1)],
            }
          : { auto: true },
      },
      axes: [
        {
          // horários "redondos" escolhidos pelo uPlot, sem sobrepor; formato 24 h
          stroke: ink2, font, grid: { show: false }, ticks: { show: false }, size: 22, space: 70,
          values: (_u, splits) => splits.map((s) => hhmm(s)),
        },
        live.current.log
          ? {
              stroke: ink2, font, size: 46, gap: 4, ticks: { show: false },
              grid: { stroke: grid, width: 1, filter: (_u, splits) => splits },
              splits: (u) => decades(u.scales.y.min ?? 0.05, u.scales.y.max ?? 10),
              values: (_u, splits) => splits.map((v) => (v >= 10 ? num(v, 0) : num(v, v >= 1 ? 0 : 1))),
            }
          : {
              stroke: ink2, font, size: 46, gap: 4, space: 28,
              grid: { stroke: grid, width: 1 }, ticks: { show: false },
              values: (_u, splits, _ax, _space, incr) =>
                splits.map((v) => num(v, decimalsFor(incr, live.current.tickDecimals))),
            },
      ],
      series: [
        {},
        { stroke: color(live.current.stroke), width: 2, spanGaps: true, points: { show: false } },
      ],
      hooks: { drawAxes: [drawBands], draw: [drawThreshold], setCursor: [moveTip] },
    };
    const u = new uPlot(opts, [live.current.ts, live.current.values] as uPlot.AlignedData, el);
    plot.current = u;
    const ro = new ResizeObserver(() => u.setSize({ width: el.clientWidth, height: el.clientHeight }));
    ro.observe(el);
    const leave = () => tip.current && (tip.current.style.display = 'none');
    u.over.addEventListener('mouseleave', leave);
    return () => {
      ro.disconnect();
      u.destroy();
      plot.current = null;
    };
  }, [p.log, scheme]);

  // Atualiza dados e janela de tempo sem recriar o gráfico
  useEffect(() => {
    plot.current?.setData([p.ts, p.values] as uPlot.AlignedData);
  }, [p.ts, p.values]);
  useEffect(() => {
    plot.current?.redraw(false, true);
  }, [p.from, p.now, p.alerts, p.threshold]);

  return (
    <div className="chart-body uplot-host" ref={box}>
      <div className="chart-tip uplot-tip" ref={tip} style={{ display: 'none' }} role="status" />
    </div>
  );
}

export function MetricChart({ metric, data, alerts, from, now }: {
  metric: Metric; data: Reading[]; alerts: Alert[]; from: number; now: number;
}) {
  const m = METRICS[metric];
  const ts = data.map((d) => d.ts);
  const values = data.map((d) => d[metric] ?? null);
  return (
    <figure className="chart">
      <figcaption className="chart-title">
        <span className="swatch" style={{ background: m.color }} aria-hidden /> {m.label} <span className="muted">({m.unit})</span>
      </figcaption>
      <TimeChart ts={ts} values={values} stroke={m.color} width={2} from={from} now={now} alerts={alerts}
        decimals={m.decimals + 1} unit={m.unit} name={m.label} tickDecimals={m.decimals} />
    </figure>
  );
}

/** Pontuação da IA em escala log: um evento forte pode passar de 1000x o limiar. */
export function ScoreChart({ data, threshold, alerts, from, now }: {
  data: ScorePoint[]; threshold: number | null; alerts: Alert[]; from: number; now: number;
}) {
  const points = data.filter((d) => d.score != null && d.score > 0);
  return (
    <figure className="chart">
      <figcaption className="chart-title">
        <span className="swatch swatch-line" aria-hidden /> Pontuação de anomalia <span className="muted">(escala log)</span>
        <span className="legend-item"><span className="legend-dash" aria-hidden /> limiar</span>
        <span className="legend-item"><span className="legend-band" aria-hidden /> alerta</span>
      </figcaption>
      <TimeChart ts={points.map((d) => d.ts)} values={points.map((d) => d.score)} stroke="var(--ink-1)" width={1.5}
        from={from} now={now} alerts={alerts} decimals={2} unit="" name="pontuação" log threshold={threshold}
        tickDecimals={0} />
    </figure>
  );
}
