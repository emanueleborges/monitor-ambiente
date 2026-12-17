"""IDS (detector de intrusão) do broker MQTT, rodando no Raspberry Pi.

Observa:
  - o log do Mosquitto (tentativas de conexão, senhas erradas, clientes e IPs);
  - os tópicos envmon/# (quantas leituras cada sensor manda, tamanhos, tópicos estranhos)
    e envmon/_security/rejected (leituras descartadas pela verificação de assinatura);
  - as estatísticas do broker em $SYS.
Publica:
  envmon/_ids/event   cada detecção (o backend grava, mostra no painel e avisa no Telegram)
  envmon/_ids/status  (retido) aprendendo/ativo, progresso, limiar e última pontuação

Variáveis de ambiente:
  MQTT_URL, MQTT_USERNAME, MQTT_PASSWORD   broker (usuário "ids" no modo seguro)
  BROKER_LOG        /mosquitto/log/mosquitto.log
  IDS_STATE_DIR     /state   (histórico de atributos e identidades conhecidas, em JSON)
  IDS_LEARN_HOURS   24       horas aprendendo o tráfego normal antes de ligar a IA
  IDS_EXPECTED_PER_MIN 12    leituras por minuto de cada sensor (1 a cada 5 s)
  METRICS_PORT      9102
"""
from __future__ import annotations

import json
import logging
import os
import signal
import threading
import time
from pathlib import Path

import paho.mqtt.client as mqtt
from prometheus_client import Counter, Gauge, start_http_server

from envmon_ml.ids_core import IdsConfig, IdsEngine
from envmon_ml.mqtt_util import broker

log = logging.getLogger("envmon.ids")

M_EVENTS = Counter("envmon_ids_events_total", "Detecções do IDS por tipo", ["kind"])
M_STATE = Gauge("envmon_ids_active", "1 = IA do IDS ativa; 0 = aprendendo o tráfego normal")
M_PROGRESS = Gauge("envmon_ids_learn_progress", "Progresso do aprendizado (0 a 1)")
M_SCORE = Gauge("envmon_ids_score", "Pontuação de anomalia do último minuto (0 a 1)")
M_THRESHOLD = Gauge("envmon_ids_threshold", "Limiar de anomalia do IDS")
M_FEATURE = Gauge("envmon_ids_minute_feature", "Atributos do último minuto analisado", ["name"])
M_LOG = Gauge("envmon_ids_broker_log_ok", "1 se o log do broker está sendo lido")
M_MQTT = Gauge("envmon_ids_mqtt_connected", "1 se o IDS está conectado ao broker")

REFIT_EVERY_S = 24 * 3600


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        return json.dumps({"ts": self.formatTime(record), "level": record.levelname,
                           "logger": record.name, "msg": record.getMessage()}, ensure_ascii=False)


class LogTail:
    """Lê linhas novas do log, sobrevivendo a arquivo truncado, recriado ou ainda inexistente."""

    def __init__(self, path: str):
        self.path = Path(path)
        self.fh = None
        self.inode = None
        self.buf = ""

    def _open(self, from_end: bool) -> bool:
        try:
            self.fh = open(self.path, encoding="utf-8", errors="replace")
        except OSError:
            self.fh = None
            return False
        self.inode = os.fstat(self.fh.fileno()).st_ino
        if from_end:
            self.fh.seek(0, os.SEEK_END)
        return True

    def lines(self) -> list[str]:
        if self.fh is None and not self._open(from_end=True):
            M_LOG.set(0)
            return []
        try:
            st = self.path.stat()
            if st.st_ino != self.inode or st.st_size < self.fh.tell():  # recriado ou truncado
                self.fh.close()
                self._open(from_end=False)
        except OSError:
            M_LOG.set(0)
            return []
        M_LOG.set(1)
        self.buf += self.fh.read()
        *full, self.buf = self.buf.split("\n")
        return full


class Store:
    """Estado em JSON simples no volume (nada de pickle): histórico de atributos e identidades."""

    def __init__(self, folder: str):
        self.dir = Path(folder)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.history = self.dir / "minutes.jsonl"
        self.state = self.dir / "state.json"

    def load(self) -> tuple[dict, list]:
        st = json.loads(self.state.read_text()) if self.state.is_file() else {}
        hist = []
        if self.history.is_file():
            for line in self.history.read_text().splitlines():
                try:
                    h = json.loads(line)
                    hist.append((float(h["t"]), [float(x) for x in h["f"]], bool(h["x"])))
                except (ValueError, KeyError, TypeError):
                    continue
        return st, hist

    def append(self, row: tuple[float, list[float], bool]) -> None:
        with open(self.history, "a") as fh:
            fh.write(json.dumps({"t": row[0], "f": row[1], "x": row[2]}) + "\n")

    def save(self, engine: IdsEngine) -> None:
        tmp = self.state.with_suffix(".tmp")
        tmp.write_text(json.dumps(engine.state()))
        tmp.replace(self.state)

    def compact(self, engine: IdsEngine) -> None:
        tmp = self.history.with_suffix(".tmp")
        tmp.write_text("".join(json.dumps({"t": t, "f": f, "x": x}) + "\n" for t, f, x in engine.history))
        tmp.replace(self.history)


def main() -> None:
    handler = logging.StreamHandler()
    if os.getenv("LOG_FORMAT") == "json":
        handler.setFormatter(JsonFormatter())
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), handlers=[handler])

    cfg = IdsConfig(
        learn_hours=float(os.getenv("IDS_LEARN_HOURS", 24)),
        expected_per_min=float(os.getenv("IDS_EXPECTED_PER_MIN", 12)),
        min_samples=int(os.getenv("IDS_MIN_SAMPLES", 120)),
    )
    store = Store(os.getenv("IDS_STATE_DIR", "/state"))
    st, hist = store.load()
    engine = IdsEngine(cfg, learn_started=time.time())
    engine.load_state(st, hist)
    if engine.learn_progress(time.time()) >= 1.0:
        engine.fit()
    store.save(engine)
    tail = LogTail(os.getenv("BROKER_LOG", "/mosquitto/log/mosquitto.log"))
    start_http_server(int(os.getenv("METRICS_PORT", 9102)))

    host, port, user, password = broker(os.getenv("MQTT_URL", "mqtt://localhost:1883"))
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"envmon-ids-{os.getpid()}")
    if user:
        client.username_pw_set(user, password)
    client.will_set("envmon/_ids/status", json.dumps({"online": False}), qos=1, retain=True)
    lock = threading.Lock()  # mensagens chegam na thread do paho; log e relógio na principal

    def status() -> dict:
        return {
            "online": True,
            "state": "learning" if engine.learning else "active",
            "progress": round(engine.learn_progress(time.time()), 3),
            "samples": sum(1 for *_, f in engine.history if not f),
            "threshold": engine.threshold,
            "score": engine.last_score,
            "learnHours": cfg.learn_hours,
        }

    def publish(alerts) -> None:
        for a in alerts:
            M_EVENTS.labels(a.kind).inc()
            log.warning("detecção %s %s %s", a.kind, a.device or "", a.detail)
            client.publish("envmon/_ids/event", json.dumps({"kind": a.kind, "deviceId": a.device, "detail": a.detail}), qos=1)

    def on_connect(c, _u, _f, rc, _p):
        if rc.is_failure:
            log.error("falha ao conectar no broker: %s", rc)
            return
        M_MQTT.set(1)
        log.info("conectado em %s:%s%s", host, port, f" como {user}" if user else "")
        c.subscribe([("envmon/#", 0), ("$SYS/broker/clients/connected", 0)])
        c.publish("envmon/_ids/status", json.dumps(status()), qos=1, retain=True)

    def on_message(_c, _u, msg):
        with lock:
            publish(engine.on_message(msg.topic, len(msg.payload), msg.payload, time.time()))

    client.on_connect = on_connect
    client.on_message = on_message
    client.on_disconnect = lambda *_a: M_MQTT.set(0)
    client.reconnect_delay_set(1, 30)

    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())

    while not stop.is_set():
        try:
            client.connect(host, port, keepalive=30)
            break
        except OSError as e:
            log.warning("broker indisponível (%s); tentando de novo em 3 s", e)
            stop.wait(3)
    client.loop_start()
    log.info("IDS %s (aprendizado: %.0f h, mínimo %d minutos limpos)",
             "aprendendo" if engine.learning else "ativo", cfg.learn_hours, cfg.min_samples)

    last_fit = time.time()
    while not stop.is_set():
        now = time.time()
        with lock:
            for line in tail.lines():
                publish(engine.on_log_line(line, now))
            was_learning = engine.learning
            alerts, closed = engine.tick(now)
            publish(alerts)
            if closed:
                store.append(engine.history[-1])
                for name, v in closed["features"].items():
                    M_FEATURE.labels(name).set(v)
                if was_learning and not engine.learning:
                    log.info("aprendizado concluído: IA do IDS ativa (limiar %.3f)", engine.threshold)
                    last_fit = now
                elif not engine.learning and now - last_fit > REFIT_EVERY_S:
                    engine.fit()  # acompanha mudanças lentas da rede (novo sensor, outro intervalo)
                    store.compact(engine)
                    last_fit = now
                store.save(engine)
                M_STATE.set(0 if engine.learning else 1)
                M_PROGRESS.set(engine.learn_progress(now))
                if engine.last_score is not None:
                    M_SCORE.set(engine.last_score)
                if engine.threshold is not None:
                    M_THRESHOLD.set(engine.threshold)
                client.publish("envmon/_ids/status", json.dumps(status()), qos=1, retain=True)
        stop.wait(1)

    client.publish("envmon/_ids/status", json.dumps({"online": False}), qos=1, retain=True).wait_for_publish(2)
    client.loop_stop()
    store.save(engine)


if __name__ == "__main__":
    main()
