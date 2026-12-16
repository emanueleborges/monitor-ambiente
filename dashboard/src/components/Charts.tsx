import {
  CartesianGrid, Line, LineChart, ReferenceArea, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';
import { METRICS, type Alert, type Metric, type Reading, type ScorePoint } from '../types';
import { hhmm, hhmmss, num } from '../format';

const axisTick = { fill: 'var(--ink-2)', fontSize: 11 };
const margin = { top: 8, right: 12, bottom: 0, left: 0 };

/** Marcas de tempo distribuídas no período inteiro (não só onde já existem dados). */
function timeTicks(from: number, to: number, n = 5): number[] {
  const step = (to - from) / (n - 1);
  return Array.from({ length: n }, (_, i) => Math.round(from + i * step));
}

function AlertBands({ alerts, from, now }: { alerts: Alert[]; from: number; now: number }) {
  return (
    <>
      {alerts
        .filter((a) => (a.endTs ?? now) >= from)
        .map((a) => (
          <ReferenceArea
            key={a.id}
            x1={Math.max(a.startTs, from)}
            x2={a.endTs ?? now}
            fill="var(--status-critical)"
            fillOpacity={0.14}
            strokeOpacity={0}
            ifOverflow="hidden"
          />
        ))}
    </>
  );
}

function ChartTooltip({ active, payload, label, unit, decimals, name }: any) {
  if (!active || !payload?.length) return null;
  const v = payload[0].value as number;
  return (
    <div className="chart-tip">
      <div className="chart-tip-time">{hhmmss(label)}</div>
      <div><strong>{num(v, decimals)}</strong> {unit} <span className="muted">{name}</span></div>
    </div>
  );
}

export function MetricChart({ metric, data, alerts, from, now }: {
  metric: Metric; data: Reading[]; alerts: Alert[]; from: number; now: number;
}) {
  const m = METRICS[metric];
  return (
    <figure className="chart">
      <figcaption className="chart-title">
        <span className="swatch" style={{ background: m.color }} aria-hidden /> {m.label} <span className="muted">({m.unit})</span>
      </figcaption>
      <div className="chart-body">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={data} margin={margin}>
            <CartesianGrid vertical={false} stroke="var(--grid)" />
            <XAxis dataKey="ts" type="number" domain={[from, now]} ticks={timeTicks(from, now)} tickFormatter={hhmm}
              tick={axisTick} stroke="var(--axis)" tickLine={false} minTickGap={40} />
            <YAxis domain={['auto', 'auto']} tick={axisTick} stroke="var(--axis)" tickLine={false} axisLine={false}
              width={44} tickFormatter={(v) => num(v, m.decimals)} />
            <AlertBands alerts={alerts} from={from} now={now} />
            <Tooltip content={<ChartTooltip unit={m.unit} decimals={m.decimals + 1} name={m.label} />}
              cursor={{ stroke: 'var(--ink-2)', strokeWidth: 1 }} isAnimationActive={false} />
            <Line type="monotone" dataKey={metric} stroke={m.color} strokeWidth={2} dot={false}
              activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }} isAnimationActive={false} connectNulls />
          </LineChart>
        </ResponsiveContainer>
      </div>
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
      <div className="chart-body">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={points} margin={margin}>
            <CartesianGrid vertical={false} stroke="var(--grid)" />
            <XAxis dataKey="ts" type="number" domain={[from, now]} ticks={timeTicks(from, now)} tickFormatter={hhmm}
              tick={axisTick} stroke="var(--axis)" tickLine={false} minTickGap={40} />
            <YAxis scale="log" domain={[0.05, 'auto']} allowDataOverflow tick={axisTick} stroke="var(--axis)"
              tickLine={false} axisLine={false} width={44} tickFormatter={(v) => (v >= 10 ? num(v, 0) : num(v, 1))} />
            <AlertBands alerts={alerts} from={from} now={now} />
            {threshold != null && (
              <ReferenceLine y={threshold} stroke="var(--status-critical)" strokeDasharray="5 4" strokeWidth={1.5} ifOverflow="extendDomain" />
            )}
            <Tooltip content={<ChartTooltip unit="" decimals={2} name="pontuação" />}
              cursor={{ stroke: 'var(--ink-2)', strokeWidth: 1 }} isAnimationActive={false} />
            <Line type="monotone" dataKey="score" stroke="var(--ink-1)" strokeWidth={1.5} dot={false}
              activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </figure>
  );
}
