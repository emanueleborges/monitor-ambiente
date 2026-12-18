"""Serviço de inferência no Raspberry Pi 5 (IA na borda, sem nuvem).

Assina  envmon/+/verified          leituras que o backend já conferiu (assinatura e contador)
Publica envmon/<device>/anomaly   a cada leitura, com a pontuação do modelo
        envmon/_inference/status  (retido) com as informações do modelo carregado

Variáveis de ambiente:
  MQTT_URL     mqtt://mosquitto:1883     (aceita mqtt://usuario:senha@host:porta)
  MQTT_USERNAME / MQTT_PASSWORD           credenciais no modo seguro do broker
  MODEL_DIRS   /models:/app/models   (a primeira pasta com modelo vence; /models é o retreinado no Pi)
  METRICS_PORT 9101   (métricas Prometheus em http://inference:9101/metrics)
"""
from __future__ import annotations

import json
import logging
import os
import signal
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path


import numpy as np
import paho.mqtt.client as mqtt
from prometheus_client import Counter, Gauge, Histogram, start_http_server

from envmon_ml.features import FEATURES, HISTORY, WINDOW, Normalizer, feature_slices, vectorize, BASELINE
from envmon_ml.mqtt_util import broker

try:
    from ai_edge_litert.interpreter import Interpreter
except ImportError:  # fallback para ambientes com TensorFlow completo
    from tensorflow.lite import Interpreter  # type: ignore

log = logging.getLogger("inference")

# Limites físicos do BME280 (datasheet). Fora disso é falha de sensor, não "anomalia de ambiente".
PHYSICAL = {"temperature": (-40.0, 85.0), "humidity": (0.0, 100.0), "pressure": (300.0, 1100.0)}
# A referência de 10 minutos só recebe leituras que o modelo considerou NORMAIS.
# Assim um evento não "contamina" a referência e o alerta termina logo que o ambiente
# volta ao normal. Se a condição anormal durar mais que FREEZE_MAX_S (ex.: o ar-condicionado
# foi desligado de vez), o sistema passa a aceitar o novo patamar como normal.
FREEZE_MAX_S = float(os.getenv("FREEZE_MAX_S", 900))

# ---- Métricas Prometheus do serviço de IA ----
M_INFER = Histogram("envmon_inference_duration_seconds", "Tempo de processamento de uma leitura (features + modelo)",
                    buckets=(0.00005, 0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.05))
M_RESULTS = Counter("envmon_inference_results_total", "Leituras analisadas, por dispositivo e resultado",
                    ["device", "result"])  # result: normal | anomaly | sensor | warmup
M_INVALID = Counter("envmon_inference_invalid_messages_total", "Mensagens de telemetria ignoradas")
M_SCORE = Gauge("envmon_inference_score", "Última pontuação de anomalia", ["device"])
M_THRESHOLD = Gauge("envmon_inference_threshold", "Limiar do modelo carregado")
M_MQTT = Gauge("envmon_inference_mqtt_connected", "1 se conectado ao broker")
M_MODEL = Gauge("envmon_inference_model_info", "Modelo carregado (valor sempre 1)", ["version", "source"])
M_MODEL_BYTES = Gauge("envmon_inference_model_bytes", "Tamanho do modelo LiteRT em bytes")
M_TRAINED = Gauge("envmon_inference_model_trained_timestamp_seconds", "Quando o modelo ativo foi treinado (epoch)")
M_RELOADS = Counter("envmon_inference_model_reloads_total", "Trocas de modelo sem reiniciar", ["result"])

LABELS = {"temperature": "temperatura", "humidity": "umidade", "pressure": "pressão"}


@dataclass
class DeviceState:
    window: deque = field(default_factory=lambda: deque(maxlen=WINDOW))   # [valores, estava_acima]
    clean: deque = field(default_factory=lambda: deque(maxlen=BASELINE))  # referência só com leituras normais
    streak: int = 0
    above_since: float | None = None
    last_seen: float = 0.0


class Detector:
    def __init__(self, model_dir: Path):
        self.meta = json.loads((model_dir / "meta.json").read_text())
        self.window = int(self.meta["window"])
        self.history = int(self.meta.get("history", HISTORY))
        if self.window != WINDOW or self.history != HISTORY:
            raise SystemExit("meta.json não bate com envmon_ml/features.py: retreine o modelo")
        self.threshold = float(self.meta["threshold"])
        self.consecutive = int(self.meta.get("consecutive", 2))
        self.interval = float(self.meta.get("interval_s", 5))
        self.norm = Normalizer.from_dict(self.meta["normalizer"])
        self.slices = feature_slices()
        self.it = Interpreter(model_path=str(model_dir / "model.tflite"), num_threads=1)
        self.it.allocate_tensors()
        self.inp = self.it.get_input_details()[0]["index"]
        self.out = self.it.get_output_details()[0]["index"]
        self.devices: dict[str, DeviceState] = {}

    def score(self, x: np.ndarray) -> tuple[float, dict[str, float]]:
        self.it.set_tensor(self.inp, x[None, :])
        self.it.invoke()
        x_hat = self.it.get_tensor(self.out)[0]
        sq = (x - x_hat) ** 2
        return float(sq.mean()), {k: float(sq[s].mean()) for k, s in self.slices.items()}

    def process(self, device: str, reading: dict) -> dict | None:
        now = time.time()
        values = [float(reading[k]) for k in FEATURES]

        # Regra 1: valor fisicamente impossível -> falha de sensor, alerta imediato.
        for k, v in zip(FEATURES, values):
            lo, hi = PHYSICAL[k]
            if not (lo <= v <= hi):
                return self._result(device, None, {}, True, "sensor", f"{LABELS[k]} fora da faixa do sensor ({v})")

        st = self.devices.get(device)
        # Buraco na transmissão (Wi-Fi caiu)? Recomeça para não misturar contextos.
        if st is None or now - st.last_seen > 3 * self.interval:
            st = self.devices[device] = DeviceState()
        st.last_seen = now

        long_condition = st.above_since is not None and now - st.above_since > FREEZE_MAX_S
        if len(st.window) == WINDOW:
            old_values, old_above = st.window.popleft()
            if not old_above or long_condition:
                st.clean.append(old_values)
        st.window.append([values, None])
        if len(st.clean) < BASELINE or len(st.window) < WINDOW:
            return None  # aquecendo: ~11 minutos (10 de referência + 1 de janela)

        win = np.asarray([w[0] for w in st.window], dtype=np.float32)

        # Regra 2: sensor travado (mesmo valor exato o minuto inteiro em todas as grandezas).
        if np.all(np.ptp(win, axis=0) == 0):  # amplitude exata; o desvio-padrão em float32 sobra ~1e-6
            return self._result(device, None, {}, True, "sensor", "leituras congeladas: sensor pode estar travado")

        base = np.asarray(st.clean, dtype=np.float32).mean(axis=0)
        total, per = self.score(vectorize(win, base, self.norm))
        above = total > self.threshold
        st.window[-1][1] = above
        st.streak = st.streak + 1 if above else 0
        st.above_since = (st.above_since or now) if above else None
        is_anomaly = st.streak >= self.consecutive

        reason = None
        if is_anomaly:
            worst = max(per, key=per.get)
            reason = f"padrão anormal de {LABELS[worst]}"
        return self._result(device, total, per, is_anomaly, "model" if is_anomaly else None, reason)

    def _result(self, device, score, per, is_anomaly, source, reason) -> dict:
        return {
            "deviceId": device,
            "ts": int(time.time() * 1000),
            "score": None if score is None else round(score, 5),
            "threshold": round(self.threshold, 5),
            "isAnomaly": bool(is_anomaly),
            "source": source,
            "reason": reason,
            "components": {k: round(v, 5) for k, v in per.items()},
            "modelVersion": self.meta["version"],
        }


class JsonFormatter(logging.Formatter):
    """Uma linha JSON por evento, no mesmo estilo dos logs do backend."""

    def format(self, record: logging.LogRecord) -> str:
        return json.dumps({"timestamp": int(record.created * 1000), "level": record.levelname.lower(),
                           "context": record.name, "message": record.getMessage()}, ensure_ascii=False)


def resolve_model_dir(dirs: list[Path]) -> Path:
    """Primeira pasta com um modelo completo. Padrão: /models (retreinado no Pi) e depois o do repositório."""
    for d in dirs:
        if (d / "meta.json").exists() and (d / "model.tflite").exists():
            return d
    raise SystemExit(f"nenhum modelo encontrado em {', '.join(map(str, dirs))}")


class ModelHolder:
    """Guarda o detector ativo e troca por um modelo novo sem reiniciar o serviço.
    O histórico de leituras de cada sensor (valores crus) é reaproveitado: não há novo aquecimento."""

    def __init__(self, dirs: list[Path]):
        self.dirs = dirs
        self.dir = resolve_model_dir(dirs)
        self.det = Detector(self.dir)
        self.stamp = self._stamp(self.dir)
        self._publish_metrics()

    @staticmethod
    def _stamp(d: Path) -> tuple[str, float]:
        return str(d), (d / "meta.json").stat().st_mtime

    def _publish_metrics(self) -> None:
        m = self.det.meta
        M_THRESHOLD.set(self.det.threshold)
        M_MODEL.clear()
        M_MODEL.labels(m["version"], m["source"]).set(1)
        M_MODEL_BYTES.set(m["model_bytes"])
        M_TRAINED.set(m.get("trained_at", 0))

    def check(self) -> bool:
        """Recarrega se a pasta ativa ou o meta.json mudou. Retorna True se trocou de modelo."""
        try:
            d = resolve_model_dir(self.dirs)
            stamp = self._stamp(d)
        except (SystemExit, OSError):
            return False
        if stamp == self.stamp:
            return False
        try:
            new = Detector(d)
        except (SystemExit, OSError, ValueError, KeyError) as e:
            log.error("modelo novo em %s inválido, mantendo o atual: %s", d, e)
            self.stamp = stamp  # não tenta de novo o mesmo arquivo a cada ciclo
            M_RELOADS.labels("error").inc()
            return False
        new.devices = self.det.devices
        old = self.det.meta["version"]
        self.det, self.dir, self.stamp = new, d, stamp
        self._publish_metrics()
        M_RELOADS.labels("ok").inc()
        log.info("modelo trocado sem reiniciar: %s -> %s (%s)", old, new.meta["version"], new.meta["source"])
        return True

    def status(self) -> dict:
        m = self.det.meta
        return {"online": True, "modelVersion": m["version"], "threshold": self.det.threshold,
                "window": self.det.window, "modelBytes": m["model_bytes"], "source": m["source"],
                "trainedAt": m.get("trained_at"), "warmupSeconds": self.det.history * self.det.interval}


def main() -> None:
    handler = logging.StreamHandler()
    if os.getenv("LOG_FORMAT", "text") == "json":
        handler.setFormatter(JsonFormatter())
    else:
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), handlers=[handler])
    host, port, user, password = broker(os.getenv("MQTT_URL", "mqtt://localhost:1883"))
    default_dirs = os.getenv("MODEL_DIR", str(Path(__file__).parent / "models"))
    dirs = [Path(p) for p in os.getenv("MODEL_DIRS", default_dirs).split(":") if p]

    holder = ModelHolder(dirs)
    start_http_server(int(os.getenv("METRICS_PORT", 9101)))
    det = holder.det
    log.info("modelo %s carregado de %s (%d bytes, limiar %.4f, janela %d)",
             det.meta["version"], holder.dir, det.meta["model_bytes"], det.threshold, det.window)

    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"envmon-inference-{os.getpid()}")
    if user:
        client.username_pw_set(user, password)
    client.will_set("envmon/_inference/status", json.dumps({"online": False}), qos=1, retain=True)

    def publish_status(c):
        c.publish("envmon/_inference/status", json.dumps(holder.status()), qos=1, retain=True)

    def on_connect(c, _u, _f, rc, _p):
        if rc.is_failure:
            log.error("falha ao conectar no broker: %s", rc)
            return
        log.info("conectado em %s:%s%s", host, port, f" como {user}" if user else "")
        M_MQTT.set(1)
        # Só leituras aceitas pelo backend: mensagem forjada ou repetida não chega à IA.
        c.subscribe("envmon/+/verified", qos=0)
        publish_status(c)

    in_alert: dict[str, bool] = {}
    last_check = [time.monotonic()]
    reload_every = float(os.getenv("MODEL_RELOAD_CHECK_S", 30))

    def on_message(c, _u, msg):
        # Verifica modelo novo aqui mesmo (mesma thread do processamento: sem corrida entre leitura e troca).
        if time.monotonic() - last_check[0] > reload_every:
            last_check[0] = time.monotonic()
            if holder.check():
                publish_status(c)
        try:
            device = msg.topic.split("/")[1]
            reading = json.loads(msg.payload)
            t0 = time.perf_counter()
            result = holder.det.process(device, reading)
            elapsed = time.perf_counter() - t0
            M_INFER.observe(elapsed)
            if result is None:
                M_RESULTS.labels(device, "warmup").inc()
                return
            result["latencyMs"] = round(elapsed * 1000, 3)
            outcome = "sensor" if result["source"] == "sensor" else ("anomaly" if result["isAnomaly"] else "normal")
            M_RESULTS.labels(device, outcome).inc()
            if result["score"] is not None:
                M_SCORE.labels(device).set(result["score"])
            c.publish(f"envmon/{device}/anomaly", json.dumps(result), qos=0)
            # Log só nas transições (abriu/fechou), não a cada leitura anômala.
            was = in_alert.get(device, False)
            if result["isAnomaly"] and not was:
                log.warning("[%s] ANOMALIA: %s (score=%s)", device, result["reason"], result["score"])
            elif was and not result["isAnomaly"]:
                log.info("[%s] voltou ao normal", device)
            in_alert[device] = result["isAnomaly"]
        except (KeyError, ValueError, TypeError) as e:
            M_INVALID.inc()
            log.warning("mensagem ignorada em %s: %s", msg.topic, e)

    def on_disconnect(*_args):
        M_MQTT.set(0)
        log.warning("desconectado do broker, reconectando...")

    client.on_connect = on_connect
    client.on_disconnect = on_disconnect
    client.on_message = on_message
    client.reconnect_delay_set(1, 30)

    stop = lambda *_: client.disconnect()  # noqa: E731
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    while True:
        try:
            client.connect(host, port, keepalive=30)
            break
        except OSError as e:
            log.warning("broker indisponível (%s), tentando de novo em 3 s", e)
            time.sleep(3)
    client.loop_forever(retry_first_connection=True)


if __name__ == "__main__":
    main()
