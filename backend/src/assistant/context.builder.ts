import { Alert, Device, Reading, Score } from '../storage/types';

/**
 * Monta o bloco de DADOS que o modelo de linguagem recebe.
 *
 * Modelos pequenos (1–3B) erram quando precisam buscar ou calcular sozinhos.
 * Por isso o backend faz a parte exata (consultas, mínimos, máximos, durações)
 * e entrega um texto curto e já interpretado. O modelo só precisa explicar.
 */

type Stats = {
  samples: number;
  temperature: { min: number | null; max: number | null; avg: number | null };
  humidity: { min: number | null; max: number | null; avg: number | null };
  pressure: { min: number | null; max: number | null; avg: number | null };
};

export interface ContextInput {
  now: number;
  device: Device & { latest: Reading | null; latestScore: Score | null; openAlert: Alert | null };
  stats24h: Stats;
  hourly: { ts: number; temperature: number; humidity: number; pressure: number }[];
  alerts: { alert: Alert; during: Stats; before: Stats }[];
  timeZone: string;
}

export function buildContext(c: ContextInput): string {
  const fmt = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
  const n = (v: number | null | undefined, unit = '') => (v == null ? '?' : `${fmt.format(v)}${unit}`);
  const dt = new Intl.DateTimeFormat('pt-BR', { timeZone: c.timeZone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const hm = new Intl.DateTimeFormat('pt-BR', { timeZone: c.timeZone, hour: '2-digit', minute: '2-digit' });
  const dur = (ms: number) => {
    const m = Math.round(ms / 60000);
    return m < 1 ? `${Math.max(1, Math.round(ms / 1000))} s` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
  };
  const range = (s: Stats, k: keyof Omit<Stats, 'samples'>, unit: string) =>
    `${n(s[k].min, unit)} a ${n(s[k].max, unit)} (média ${n(s[k].avg, unit)})`;

  const d = c.device;
  const lines: string[] = [];
  lines.push(`Agora: ${dt.format(c.now)}.`);
  const ago = d.lastSeen ? Math.round((c.now - d.lastSeen) / 1000) : null;
  lines.push(`Sensor "${d.id}": ${d.status === 'online' ? 'online' : 'OFFLINE'}${ago != null ? `, última leitura há ${ago} s` : ''}.`);
  if (d.latest) {
    lines.push(`Leitura atual: temperatura ${n(d.latest.temperature, ' °C')}, umidade ${n(d.latest.humidity, ' %')}, pressão ${n(d.latest.pressure, ' hPa')}.`);
  }
  if (c.stats24h.samples > 0) {
    lines.push(`Últimas 24 h: temperatura ${range(c.stats24h, 'temperature', ' °C')}; umidade ${range(c.stats24h, 'humidity', ' %')}; pressão ${range(c.stats24h, 'pressure', ' hPa')}.`);
  }
  if (c.hourly.length > 1) {
    lines.push(`Médias por hora (mais antiga primeiro): ${c.hourly
      .map((h) => `${hm.format(h.ts)} ${n(h.temperature, '°C')}/${n(h.humidity, '%')}`)
      .join('; ')}.`);
  }

  const sc = d.latestScore;
  if (d.openAlert) {
    lines.push(`Estado da IA: EM ALERTA desde ${hm.format(d.openAlert.startTs)} (${dur(c.now - d.openAlert.startTs)}), motivo: ${d.openAlert.reason ?? 'anomalia'}.`);
  } else if (sc && sc.score != null && c.now - sc.ts < 60_000) {
    const pct = Math.round((sc.score / sc.threshold) * 100);
    lines.push(`Estado da IA: normal (pontuação em ${pct}% do limiar de alerta).`);
  } else {
    lines.push('Estado da IA: sem análise recente (o detector precisa de 11 min de leituras para começar).');
  }

  if (c.alerts.length) {
    lines.push('Incidentes recentes (mais recente primeiro):');
    for (const { alert: a, during, before } of c.alerts) {
      const end = a.endTs ?? c.now;
      const status = a.endTs ? `durou ${dur(end - a.startTs)}` : `em andamento há ${dur(end - a.startTs)}`;
      const sev = a.maxScore != null && sc?.threshold ? `; intensidade ${Math.round(a.maxScore / sc.threshold)}x o limiar` : '';
      const origin = a.source === 'sensor' ? ' [falha de sensor, não do ambiente]' : '';
      lines.push(
        `- ${dt.format(a.startTs)}, ${status}: ${a.reason ?? 'anomalia'}${origin}${sev}. ` +
          `Durante: temperatura ${n(during.temperature.min, '°C')}–${n(during.temperature.max, '°C')}, ` +
          `umidade ${n(during.humidity.min, '%')}–${n(during.humidity.max, '%')}, pressão ${n(during.pressure.min)}–${n(during.pressure.max, ' hPa')}. ` +
          `Nos 10 min antes: temperatura média ${n(before.temperature.avg, '°C')}, umidade média ${n(before.humidity.avg, '%')}, pressão média ${n(before.pressure.avg, ' hPa')}.`,
      );
    }
  } else {
    lines.push('Nenhum incidente registrado nas últimas 24 h.');
  }
  return lines.join('\n');
}

export const SYSTEM_PROMPT = `Você é o assistente do EnvMon AI, um monitor de ambiente que roda num Raspberry Pi 5.
Um sensor ESP32-C3 mede temperatura, umidade e pressão a cada 5 segundos. Um modelo de IA local compara o último minuto com o padrão normal aprendido e com os 10 minutos anteriores; quando foge do padrão, abre um incidente.

Regras:
- Responda sempre em português do Brasil, de forma direta: no máximo 4 frases curtas.
- Use SOMENTE as informações do bloco DADOS. Nunca invente números, horários ou eventos.
- Se os DADOS não permitem responder, diga isso claramente.
- Ao explicar um incidente, compare "durante" com "nos 10 min antes" e diga o que mudou.
- Você pode sugerir causas prováveis do mundo real (porta ou janela aberta, ar-condicionado desligado, aparelho esquentando o ambiente, chuva, sensor com defeito), mas deixe claro que é uma hipótese.
- Incidentes marcados como falha de sensor indicam problema no equipamento, não no ambiente.
- Não use markdown pesado: sem títulos e sem tabelas.`;
