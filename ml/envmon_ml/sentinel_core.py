"""Sentinela: IA que vigia a saúde do próprio sistema (AIOps), lógica pura e testável.

Três camadas, como no IDS:
  1. Limites físicos do Raspberry Pi, que valem desde o primeiro minuto: temperatura alta,
     fonte fraca (subtensão) ou CPU sendo freada, disco quase cheio.
  2. Previsão de tendência: reta sobre o histórico recente de temperatura, memória e disco
     ("disco cheio em ~3 dias", "80 °C em ~12 min"). Avisa antes de quebrar.
  3. Anomalia multivariada: Isolation Forest + "acima/abaixo do que já foi visto" sobre as
     métricas de cada minuto (Pi, API, MQTT, IA). Aprende o normal da SUA instalação (24 h).
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np

from envmon_ml.ids_core import IsolationForest

# ---------------------------------------------------------------- métricas


@dataclass(frozen=True)
class Metric:
    name: str
    label: str        # como aparece para você
    unit: str
    promql: str | None = None  # None = coletada do próprio Pi (/proc, /sys)
    fmt: str = "{:.0f}"


METRICS: list[Metric] = [
    Metric("cpu_pct", "CPU do Pi", "%"),
    Metric("mem_pct", "Memória do Pi", "%"),
    Metric("temp_c", "Temperatura do Pi", "°C", fmt="{:.1f}"),
    Metric("load1", "Carga (1 min)", "", fmt="{:.2f}"),
    Metric("disk_pct", "Cartão SD usado", "%", fmt="{:.1f}"),
    Metric("api_p95_ms", "Latência da API (p95)", "ms",
           'histogram_quantile(0.95, sum by (le) (rate(envmon_http_request_duration_seconds_bucket{route!~".*assistant.*"}[5m]))) * 1000'),
    Metric("api_rpm", "Requisições na API", "/min",
           'sum(rate(envmon_http_requests_total{route!~".*metrics.*"}[5m])) * 60'),
    Metric("api_errors_pct", "Erros 5xx na API", "%",
           'sum(rate(envmon_http_requests_total{status=~"5.."}[5m])) / clamp_min(sum(rate(envmon_http_requests_total[5m])), 1e-9) * 100',
           fmt="{:.1f}"),
    Metric("mqtt_rpm", "Mensagens MQTT recebidas", "/min", "sum(rate(envmon_mqtt_messages_total[5m])) * 60"),
    Metric("inference_p95_ms", "Tempo da IA de anomalias (p95)", "ms",
           "histogram_quantile(0.95, sum by (le) (rate(envmon_inference_duration_seconds_bucket[5m]))) * 1000", fmt="{:.2f}"),
    Metric("loop_lag_ms", "Atraso do event loop do backend", "ms",
           "max(envmon_backend_nodejs_eventloop_lag_p99_seconds) * 1000", fmt="{:.1f}"),
    Metric("backend_mem_mb", "Memória do backend", "MB", "max(envmon_backend_process_resident_memory_bytes) / 1e6"),
    Metric("targets_down", "Serviços fora do ar", "", 'count(up == 0) or vector(0)'),
    Metric("stale_devices", "Sensores sem leitura (> 1 min)", "",
           "count(time() - envmon_device_last_seen_timestamp_seconds > 60) or vector(0)"),
]
NAMES = [m.name for m in METRICS]
BY_NAME = {m.name: m for m in METRICS}

# ---------------------------------------------------------------- leitura do Pi


def cpu_times(proc_stat: str) -> tuple[float, float]:
    """(ocioso, total) da linha 'cpu' de /proc/stat."""
    parts = [float(x) for x in proc_stat.splitlines()[0].split()[1:]]
    idle = parts[3] + (parts[4] if len(parts) > 4 else 0.0)
    return idle, sum(parts)


def cpu_pct(prev: tuple[float, float] | None, cur: tuple[float, float]) -> float | None:
    if prev is None or cur[1] <= prev[1]:
        return None
    return 100.0 * (1.0 - (cur[0] - prev[0]) / (cur[1] - prev[1]))


def mem_pct(meminfo: str) -> float | None:
    kv = {}
    for line in meminfo.splitlines():
        k, _, rest = line.partition(":")
        if rest.strip():
            kv[k] = float(rest.split()[0])
    if "MemTotal" not in kv or "MemAvailable" not in kv:
        return None
    return 100.0 * (1.0 - kv["MemAvailable"] / kv["MemTotal"])


# Bits de /sys/.../get_throttled (firmware do Raspberry Pi)
THROTTLE_NOW = {0x1: "subtensão (fonte fraca)", 0x2: "frequência limitada", 0x4: "CPU freada", 0x8: "limite de temperatura"}
THROTTLE_PAST = {0x10000: "subtensão", 0x20000: "frequência limitada", 0x40000: "CPU freada", 0x80000: "limite de temperatura"}


def decode_throttled(value: int) -> tuple[list[str], list[str]]:
    now = [t for bit, t in THROTTLE_NOW.items() if value & bit]
    past = [t for bit, t in THROTTLE_PAST.items() if value & bit]
    return now, past


# ---------------------------------------------------------------- previsão de tendência


@dataclass(frozen=True)
class Forecast:
    metric: str
    limit: float
    window_s: float    # quanto histórico usar na reta
    horizon_s: float   # avisa se o limite for atingido antes disso
    min_rise: float    # subida mínima na janela para levar a sério (ruído)


FORECASTS = [
    Forecast("temp_c", 80.0, 20 * 60, 20 * 60, 2.0),
    Forecast("mem_pct", 95.0, 30 * 60, 30 * 60, 5.0),
    Forecast("disk_pct", 90.0, 24 * 3600, 3 * 86400, 0.3),
]


def eta_to_limit(ts: np.ndarray, vals: np.ndarray, limit: float, min_rise: float) -> float | None:
    """Segundos até a reta ajustada cruzar o limite (None = não está subindo de verdade)."""
    ok = np.isfinite(vals)
    ts, vals = ts[ok], vals[ok]
    if len(ts) < 6 or ts[-1] - ts[0] <= 0:
        return None
    slope, intercept = np.polyfit(ts - ts[-1], vals, 1)
    if slope <= 0 or slope * (ts[-1] - ts[0]) < min_rise:
        return None
    now_fit = intercept
    if now_fit >= limit:
        return 0.0
    return float((limit - now_fit) / slope)


def human_duration(s: float) -> str:
    if s < 90:
        return f"{max(1, round(s))} s"
    if s < 5400:
        return f"{round(s / 60)} min"
    if s < 2 * 86400:
        return f"{s / 3600:.1f} h".replace(".", ",")
    return f"{s / 86400:.1f} dias".replace(".", ",")


# ---------------------------------------------------------------- motor


@dataclass
class Alert:
    kind: str   # pi_hot | pi_power | disk_full | forecast | anomaly | recovered | adapted
    key: str
    title: str
    detail: dict = field(default_factory=dict)


@dataclass
class SentinelConfig:
    temp_limit: float = 80.0
    disk_limit: float = 90.0
    learn_hours: float = 24.0
    min_samples: int = 120
    quantile: float = 0.995
    margin: float = 1.05
    range_log: float = math.log(2.5)  # ~2,5x além do maior (ou menor) valor já visto
    consecutive: int = 3              # métricas de sistema oscilam mais que o tráfego MQTT
    # Aprendizado contínuo: um desvio que dura isso, sem nenhum alerta de limite físico no meio,
    # vira o novo normal (ex.: sensor novo dobrando o MQTT). A IA retreina e avisa.
    adapt_hours: float = 6.0
    cooldown_s: float = 1800.0
    history_minutes: int = 7 * 24 * 60


class Sentinel:
    def __init__(self, cfg: SentinelConfig | None = None, learn_started: float | None = None):
        self.cfg = cfg or SentinelConfig()
        self.learn_started = learn_started
        self.history: list[tuple[float, list[float], bool]] = []
        self.model: IsolationForest | None = None
        self.threshold: float | None = None
        self.median = np.zeros(len(NAMES))
        self.lo = np.zeros(len(NAMES))
        self.hi = np.zeros(len(NAMES))
        self.p05 = np.zeros(len(NAMES))
        self.p95 = np.zeros(len(NAMES))
        self.scale = np.ones(len(NAMES))
        self.used = np.ones(len(NAMES), dtype=bool)   # métricas com dado no aprendizado
        self.streak = 0
        self.in_anomaly = False
        self.episode_start: float | None = None
        self.episode_rule_hits = 0
        self.last_score: float | None = None
        self.last_values: dict[str, float | None] = {}
        self.forecasts: dict[str, float] = {}
        self._last_alert: dict[str, float] = {}

    # ---------- estado
    @property
    def learning(self) -> bool:
        return self.model is None

    def learn_progress(self, now: float) -> float:
        if not self.learning:
            return 1.0
        started = now if self.learn_started is None else self.learn_started
        by_time = (now - started) / (self.cfg.learn_hours * 3600) if self.cfg.learn_hours > 0 else 1.0
        clean = sum(1 for *_, f in self.history if not f)
        return float(min(1.0, by_time, clean / self.cfg.min_samples))

    # ---------- transformações
    @staticmethod
    def _x(v: np.ndarray) -> np.ndarray:
        """Escala log (sinal preservado): 10 ms -> 100 ms pesa o mesmo que 100 -> 1000 ms."""
        v = np.atleast_2d(np.asarray(v, dtype=np.float64))
        return np.sign(v) * np.log1p(np.abs(v))

    def _impute(self, vec: np.ndarray) -> np.ndarray:
        out = vec.copy()
        bad = ~np.isfinite(out)
        out[bad] = self.median[bad]
        return out

    # ---------- um minuto
    def observe(self, now: float, values: dict[str, float | None], throttled: int | None = None) -> list[Alert]:
        self.last_values = dict(values)
        vec = np.array([np.nan if values.get(n) is None else float(values[n]) for n in NAMES])
        alerts: list[Alert] = []
        flagged = False

        # 1) limites físicos do Pi
        temp = values.get("temp_c")
        if temp is not None and temp >= self.cfg.temp_limit:
            alerts.append(Alert("pi_hot", "hot", f"Raspberry Pi quente: {temp:.1f} °C",
                                {"value": round(temp, 1), "limit": self.cfg.temp_limit,
                                 "hint": "melhore a ventilação ou use um cooler; acima de ~85 °C a CPU é freada"}))
        if throttled:
            now_flags, past_flags = decode_throttled(throttled)
            if now_flags:
                alerts.append(Alert("pi_power", "power", "Raspberry Pi limitado agora: " + ", ".join(now_flags),
                                    {"flags": now_flags, "hint": "use a fonte oficial de 27 W (5 V/5 A) do Pi 5"}))
        disk = values.get("disk_pct")
        if disk is not None and disk >= self.cfg.disk_limit:
            alerts.append(Alert("disk_full", "disk", f"Cartão SD {disk:.0f}% cheio",
                                {"value": round(disk, 1), "hint": "docker system prune; reduza RETENTION_DAYS"}))
        rule_hit = bool(alerts)

        # 2) tendência
        self.history.append((now, vec.tolist(), 0))
        del self.history[: -self.cfg.history_minutes]
        self.forecasts = {}
        ts = np.array([h[0] for h in self.history])
        for f in FORECASTS:
            i = NAMES.index(f.metric)
            sel = ts >= now - f.window_s
            if sel.sum() < 6:
                continue
            vals = np.array([h[1][i] for h, s in zip(self.history, sel) if s], dtype=np.float64)
            eta = eta_to_limit(ts[sel], vals, f.limit, f.min_rise)
            if eta is None:
                continue
            self.forecasts[f.metric] = eta
            current = values.get(f.metric)
            if eta < f.horizon_s and current is not None and current < f.limit:
                m = BY_NAME[f.metric]
                alerts.append(Alert("forecast", f"fc:{f.metric}",
                                    f"{m.label} deve chegar a {f.limit:g}{m.unit} em ~{human_duration(eta)}",
                                    {"metric": f.metric, "value": round(current, 1), "limit": f.limit, "etaSeconds": round(eta)}))

        # 3) anomalia multivariada
        if self.model is not None:
            x = self._x(self._impute(vec))[:, self.used]
            score = float(self.model.score(x)[0])
            self.last_score = score
            excess = self.range_excess(vec)
            if score > self.threshold or excess > self.cfg.range_log:
                self.streak += 1
                flagged = True
                if self.episode_start is None:
                    self.episode_start, self.episode_rule_hits = now, 0
                self.episode_rule_hits += int(rule_hit)
                if self.streak == self.cfg.consecutive:
                    self.in_anomaly = True
                    top = self.explain(vec)
                    alerts.append(Alert("anomaly", "anomaly", "Sistema fora do padrão aprendido",
                                        {"score": round(score, 3), "top": top}))
            else:
                if self.in_anomaly:
                    alerts.append(Alert("recovered", "recovered", "Sistema voltou ao normal", {"score": round(score, 3)}))
                self.in_anomaly = False
                self.streak = 0
                self.episode_start = None

        # código no histórico: 0 = limpo (entra no treino), 1 = desvio da IA, 2 = limite físico/previsão
        code = 2 if rule_hit else (1 if flagged else 0)
        self.history[-1] = (now, vec.tolist(), code)
        if (self.model is not None and self.episode_start is not None and self.episode_rule_hits == 0
                and now - self.episode_start >= self.cfg.adapt_hours * 3600):
            alerts.append(self._adapt(vec, now))
        if self.learning and self.learn_progress(now) >= 1.0:
            self.fit()
        return self._emit(alerts, now)

    def _adapt(self, vec: np.ndarray, now: float) -> Alert:
        """Aceita o desvio longo e estável como o novo normal: os minutos dele entram no treino."""
        top = self.explain(vec)
        start = self.episode_start or now
        self.history = [(t, f, 0 if (c == 1 and t >= start) else c) for t, f, c in self.history]
        self.fit()
        self.in_anomaly = False
        self.episode_start = None
        hours = (now - start) / 3600
        return Alert("adapted", "adapted", f"Novo padrão aprendido depois de {hours:.0f} h estável".replace(".", ","),
                     {"top": top, "hint": "se não foi uma mudança sua, verifique o que mudou no sistema"})

    # ---------- modelo
    def fit(self) -> bool:
        rows = np.array([f for _, f, flagged in self.history if not flagged], dtype=np.float64)
        if len(rows) < self.cfg.min_samples:
            return False
        finite = np.isfinite(rows)
        self.used = finite.mean(axis=0) > 0.5  # métrica sem dado (ex.: Prometheus desligado) fica de fora
        if not self.used.any():
            return False
        self.median = np.array([np.median(c[np.isfinite(c)]) if np.isfinite(c).any() else 0.0 for c in rows.T])
        filled = np.where(finite, rows, self.median)
        X = self._x(filled)
        self.lo, self.hi = X.min(axis=0), X.max(axis=0)
        self.p05, self.p95 = np.percentile(filled, 5, axis=0), np.percentile(filled, 95, axis=0)
        mad = np.median(np.abs(X - np.median(X, axis=0)), axis=0)
        # piso de 0,1 em escala log (~10 %): métrica muito estável não vira alarme por oscilação pequena
        self.scale = 1.4826 * mad + 0.1
        model = IsolationForest(seed=11).fit(X[:, self.used])
        scores = model.score(X[:, self.used])
        self.model = model
        self.threshold = float(np.quantile(scores, self.cfg.quantile) * self.cfg.margin)
        self.streak = 0
        return True

    def range_excess(self, vec: np.ndarray) -> float:
        x = self._x(self._impute(vec))[0]
        over = np.maximum(x - self.hi, self.lo - x)
        over[~self.used] = 0
        return float(np.max(over, initial=0.0))

    def zscores(self, vec: np.ndarray) -> np.ndarray:
        z = (self._x(self._impute(vec))[0] - self._x(self.median)[0]) / self.scale
        z[~self.used] = 0
        return z

    def explain(self, vec: np.ndarray, top: int = 3) -> list[dict]:
        """As métricas mais longe do normal, em linguagem humana: valor e faixa normal."""
        z = self.zscores(vec)
        out = []
        for i in np.argsort(-np.abs(z))[:top]:
            if abs(z[i]) < 2.5 or not np.isfinite(vec[i]):
                continue
            m = METRICS[i]
            out.append({
                "metric": m.name, "label": m.label, "unit": m.unit,
                "value": float(vec[i]), "normal": [float(self.p05[i]), float(self.p95[i])],
                "direction": "alto" if z[i] > 0 else "baixo",
                "text": f"{m.label} {m.fmt.format(vec[i])}{m.unit} (normal {m.fmt.format(self.p05[i])}–{m.fmt.format(self.p95[i])}{m.unit})",
            })
        return out

    def health(self) -> list[dict]:
        """Estado de cada métrica para o painel."""
        vec = np.array([np.nan if self.last_values.get(n) is None else float(self.last_values[n]) for n in NAMES])
        z = self.zscores(vec) if self.model is not None else np.zeros(len(NAMES))
        out = []
        for i, m in enumerate(METRICS):
            v = vec[i]
            state = "unknown" if not np.isfinite(v) else ("learning" if self.model is None else
                    "critical" if abs(z[i]) >= 5 else "warning" if abs(z[i]) >= 3 else "ok")
            out.append({
                "metric": m.name, "label": m.label, "unit": m.unit,
                "value": None if not np.isfinite(v) else round(float(v), 3),
                "normal": None if self.model is None or not self.used[i] else [round(float(self.p05[i]), 3), round(float(self.p95[i]), 3)],
                "z": round(float(z[i]), 2), "state": state,
                "etaSeconds": round(self.forecasts[m.name]) if m.name in self.forecasts else None,
            })
        return out

    # ---------- anti-spam
    def _emit(self, alerts: list[Alert], now: float) -> list[Alert]:
        out = []
        for a in alerts:
            k = f"{a.kind}:{a.key}"
            last = self._last_alert.get(k)
            if a.kind != "recovered" and last is not None and now - last < self.cfg.cooldown_s:
                continue
            self._last_alert[k] = now
            out.append(a)
        return out

    # ---------- persistência (JSON)
    def load(self, learn_started: float | None, history: list[tuple[float, list[float], bool]]) -> None:
        if learn_started is not None:
            self.learn_started = learn_started
        self.history = [h for h in history if len(h[1]) == len(NAMES)][-self.cfg.history_minutes:]
