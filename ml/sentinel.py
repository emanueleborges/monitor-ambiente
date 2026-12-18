"""Sentinela: observabilidade com IA. Vigia o Raspberry Pi e os serviços do EnvMon.

A cada minuto:
  - lê CPU, memória, carga, temperatura e limitações do firmware do próprio Pi (/proc, /sys);
  - lê o espaço do cartão SD;
  - consulta o Prometheus (latência e erros da API, mensagens MQTT, tempo da IA, memória do
    backend, serviços fora do ar, sensores sem leitura), se o perfil "observability" estiver ligado;
  - avalia com a IA (sentinel_core) e publica:
      envmon/_sentinel/event   cada alerta (o backend grava, mostra no painel e manda no Telegram)
      envmon/_sentinel/status  (retido) aprendendo/ativo, saúde de cada métrica, previsões

Variáveis: MQTT_URL, MQTT_USERNAME, MQTT_PASSWORD, PROMETHEUS_URL (http://prometheus:9090),
HOST_PROC (/host/proc), HOST_SYS (/host/sys), DISK_PATH (/host/disk), SENTINEL_STATE_DIR (/state),
SENTINEL_LEARN_HOURS (24), METRICS_PORT (9103), SENTINEL_INTERVAL_S (60).
"""
from __future__ import annotations

import glob
import json
import logging
import os
import signal
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path

import paho.mqtt.client as mqtt
from prometheus_client import Counter, Gauge, start_http_server

from envmon_ml.mqtt_util import broker
from envmon_ml.sentinel_core import METRICS, Sentinel, SentinelConfig, cpu_pct, cpu_times, mem_pct

log = logging.getLogger("envmon.sentinel")

M_VALUE = Gauge("envmon_sentinel_metric", "Última leitura de cada métrica vigiada", ["metric"])
M_Z = Gauge("envmon_sentinel_deviation", "Desvio da métrica em relação ao normal aprendido (desvios robustos)", ["metric"])
M_SCORE = Gauge("envmon_sentinel_score", "Pontuação de anomalia do sistema (0 a 1)")
M_THRESHOLD = Gauge("envmon_sentinel_threshold", "Limiar de anomalia da sentinela")
M_ACTIVE = Gauge("envmon_sentinel_active", "1 = IA ativa; 0 = aprendendo o normal")
M_PROGRESS = Gauge("envmon_sentinel_learn_progress", "Progresso do aprendizado (0 a 1)")
M_ETA = Gauge("envmon_sentinel_forecast_seconds", "Previsão: segundos até a métrica chegar ao limite", ["metric"])
M_EVENTS = Counter("envmon_sentinel_events_total", "Alertas da sentinela por tipo", ["kind"])
M_PROM = Gauge("envmon_sentinel_prometheus_ok", "1 se o Prometheus respondeu na última coleta")


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        return json.dumps({"ts": self.formatTime(record), "level": record.levelname,
                           "logger": record.name, "msg": record.getMessage()}, ensure_ascii=False)


class HostReader:
    """Métricas do próprio Raspberry Pi, lidas dos /proc e /sys do host montados só para leitura."""

    def __init__(self, proc: str, sys_: str, disk: str):
        self.proc, self.sys, self.disk = Path(proc), Path(sys_), disk
        self.prev_cpu: tuple[float, float] | None = None
        # Profundidade fixa: um glob recursivo no /sys entra em laços de links e não termina.
        # Pi 4: soc/soc:firmware/get_throttled; Pi 5: soc@107c000000/soc@107c000000:firmware/...
        found = sorted(glob.glob(f"{sys_}/devices/platform/*/*firmware*/get_throttled")
                       + glob.glob(f"{sys_}/devices/platform/*/*/*firmware*/get_throttled"))
        self.throttled_file = Path(found[0]) if found else None

    def _read(self, p: Path) -> str | None:
        try:
            return p.read_text()
        except OSError:
            return None

    def read(self) -> tuple[dict[str, float | None], int | None]:
        out: dict[str, float | None] = {}
        stat = self._read(self.proc / "stat")
        if stat:
            cur = cpu_times(stat)
            out["cpu_pct"] = cpu_pct(self.prev_cpu, cur)
            self.prev_cpu = cur
        mem = self._read(self.proc / "meminfo")
        out["mem_pct"] = mem_pct(mem) if mem else None
        load = self._read(self.proc / "loadavg")
        out["load1"] = float(load.split()[0]) if load else None
        temps = []
        for z in sorted(self.sys.glob("class/thermal/thermal_zone*/temp")):
            t = self._read(z)
            if t and t.strip().lstrip("-").isdigit():
                temps.append(int(t) / 1000.0)
        out["temp_c"] = max(temps) if temps else None
        try:
            st = os.statvfs(self.disk)
            out["disk_pct"] = 100.0 * (1 - st.f_bavail / st.f_blocks) if st.f_blocks else None
        except OSError:
            out["disk_pct"] = None
        throttled = None
        if self.throttled_file:
            raw = self._read(self.throttled_file)
            try:
                throttled = int(raw.strip(), 16) if raw else None
            except ValueError:
                throttled = None
        return out, throttled


def query_prometheus(base: str, promql: str, timeout: float = 4.0) -> float | None:
    url = f"{base}/api/v1/query?{urllib.parse.urlencode({'query': promql})}"
    with urllib.request.urlopen(url, timeout=timeout) as r:  # noqa: S310 (URL fixa da rede interna)
        data = json.load(r)
    res = data.get("data", {}).get("result", [])
    if not res:
        return None
    v = float(res[0]["value"][1])
    return v if v == v and abs(v) != float("inf") else None  # descarta NaN/Inf


def main() -> None:
    handler = logging.StreamHandler()
    if os.getenv("LOG_FORMAT") == "json":
        handler.setFormatter(JsonFormatter())
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), handlers=[handler])

    cfg = SentinelConfig(
        learn_hours=float(os.getenv("SENTINEL_LEARN_HOURS", 24)),
        min_samples=int(os.getenv("SENTINEL_MIN_SAMPLES", 120)),
    )
    interval = float(os.getenv("SENTINEL_INTERVAL_S", 60))
    prom_url = os.getenv("PROMETHEUS_URL", "http://prometheus:9090").rstrip("/")
    state_dir = Path(os.getenv("SENTINEL_STATE_DIR", "/state"))
    state_dir.mkdir(parents=True, exist_ok=True)
    hist_file, meta_file = state_dir / "sentinel-minutes.jsonl", state_dir / "sentinel-state.json"

    sentinel = Sentinel(cfg, learn_started=time.time())
    meta = json.loads(meta_file.read_text()) if meta_file.is_file() else {}
    history = []
    if hist_file.is_file():
        for line in hist_file.read_text().splitlines():
            try:
                h = json.loads(line)
                history.append((float(h["t"]), [float("nan") if x is None else float(x) for x in h["f"]], bool(h["x"])))
            except (ValueError, KeyError, TypeError):
                continue
    sentinel.load(meta.get("learn_started"), history)
    if sentinel.learn_progress(time.time()) >= 1.0:
        sentinel.fit()
    meta_file.write_text(json.dumps({"learn_started": sentinel.learn_started}))

    host = HostReader(os.getenv("HOST_PROC", "/host/proc"), os.getenv("HOST_SYS", "/host/sys"), os.getenv("DISK_PATH", "/host/disk"))
    log.info("lendo o Pi em %s; limitações do firmware: %s", host.proc, host.throttled_file or "indisponível")
    start_http_server(int(os.getenv("METRICS_PORT", 9103)))

    h, p, user, password = broker(os.getenv("MQTT_URL", "mqtt://localhost:1883"))
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"envmon-sentinel-{os.getpid()}")
    if user:
        client.username_pw_set(user, password)
    client.will_set("envmon/_sentinel/status", json.dumps({"online": False}), qos=1, retain=True)
    client.on_connect = lambda c, _u, _f, rc, _p: log.info("broker: %s", rc) if not rc.is_failure else log.error("broker recusou: %s", rc)
    client.reconnect_delay_set(1, 30)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    while not stop.is_set():
        try:
            client.connect(h, p, keepalive=60)
            break
        except OSError as e:
            log.warning("broker indisponível (%s); tentando em 3 s", e)
            stop.wait(3)
    client.loop_start()
    host.read()  # 1ª leitura de CPU serve de referência

    prom_ok_before = None
    next_run = time.time() + interval
    while not stop.wait(max(0.0, next_run - time.time())):
        next_run += interval
        now = time.time()
        values, throttled = host.read()
        prom_ok = True
        for m in METRICS:
            if not m.promql:
                continue
            try:
                values[m.name] = query_prometheus(prom_url, m.promql)
            except OSError:
                prom_ok = False
                values[m.name] = None
        if not prom_ok:
            for m in METRICS:
                if m.promql:
                    values[m.name] = None
        M_PROM.set(1 if prom_ok else 0)
        if prom_ok != prom_ok_before:
            log.info("Prometheus %s", "respondendo" if prom_ok else f"indisponível em {prom_url}: só métricas do Pi")
            prom_ok_before = prom_ok

        was_learning = sentinel.learning
        alerts = sentinel.observe(now, values, throttled)
        with open(hist_file, "a") as fh:
            t, f, x = sentinel.history[-1]
            fh.write(json.dumps({"t": t, "f": [None if v != v else v for v in f], "x": x}) + "\n")
        if was_learning and not sentinel.learning:
            log.info("aprendizado concluído: IA da sentinela ativa (limiar %.3f)", sentinel.threshold)
        if not sentinel.learning and int(now) % 86400 < interval:  # uma vez por dia: retreina e compacta
            sentinel.fit()
            hist_file.write_text("".join(
                json.dumps({"t": t, "f": [None if v != v else v for v in f], "x": x}) + "\n" for t, f, x in sentinel.history))

        for a in alerts:
            M_EVENTS.labels(a.kind).inc()
            log.warning("%s: %s %s", a.kind, a.title, a.detail)
            client.publish("envmon/_sentinel/event", json.dumps({"kind": a.kind, "title": a.title, "detail": a.detail}), qos=1)

        health = sentinel.health()
        for item in health:
            if item["value"] is not None:
                M_VALUE.labels(item["metric"]).set(item["value"])
            M_Z.labels(item["metric"]).set(item["z"])
            if item["etaSeconds"] is not None:
                M_ETA.labels(item["metric"]).set(item["etaSeconds"])
        M_ACTIVE.set(0 if sentinel.learning else 1)
        M_PROGRESS.set(sentinel.learn_progress(now))
        if sentinel.last_score is not None:
            M_SCORE.set(sentinel.last_score)
        if sentinel.threshold is not None:
            M_THRESHOLD.set(sentinel.threshold)
        client.publish("envmon/_sentinel/status", json.dumps({
            "online": True,
            "state": "learning" if sentinel.learning else ("anomaly" if sentinel.in_anomaly else "active"),
            "progress": round(sentinel.learn_progress(now), 3),
            "learnHours": cfg.learn_hours,
            "score": sentinel.last_score, "threshold": sentinel.threshold,
            "prometheus": prom_ok, "ts": int(now * 1000),
            "metrics": health,
        }), qos=1, retain=True)

    client.publish("envmon/_sentinel/status", json.dumps({"online": False}), qos=1, retain=True).wait_for_publish(2)
    client.loop_stop()


if __name__ == "__main__":
    main()
