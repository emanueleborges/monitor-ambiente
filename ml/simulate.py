"""Simulador de nós sensores: publica leituras realistas via MQTT, sem precisar de hardware.

Uso:
  python simulate.py --mqtt mqtt://192.168.1.9:1883 --devices sala,quarto
  python simulate.py --speed 10 --anomaly-every 120   # 10x mais rápido, anomalia a cada ~2 min

Com o simulador rodando, digite no terminal (e Enter) para injetar um evento na hora:
  s = pico   p = porta aberta   h = aquecedor   g = falha de pressão
"""
from __future__ import annotations

import argparse
import json
import random
import select
import sys
import time
import os

import numpy as np
import paho.mqtt.client as mqtt

from envmon_ml import synthetic
from envmon_ml.mqtt_util import broker, load_device_keys, sign_payload

KEYS = {"s": "spike", "p": "door_open", "h": "heater", "g": "pressure_glitch"}


class Event:
    def __init__(self, kind: str):
        self.kind = kind
        self.i = 0
        self.length = {"spike": 2, "door_open": 36, "heater": 60, "pressure_glitch": 3}[kind]
        self.sign = random.choice([-1, 1])

    def apply(self, v: np.ndarray) -> bool:
        r = self.i / max(1, self.length - 1)
        if self.kind == "spike":
            v[0] += self.sign * 4.5
        elif self.kind == "door_open":
            v[1] += 14 * r
            v[0] += 1.5 * r
        elif self.kind == "heater":
            v[0] += 5 * r
        else:
            v[2] += self.sign * 6
        self.i += 1
        return self.i < self.length


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--mqtt", default="mqtt://localhost:1883")
    ap.add_argument("--devices", default="sala,quarto")
    ap.add_argument("--interval", type=float, default=5)
    ap.add_argument("--speed", type=float, default=1, help="acelera o envio (1 = tempo real)")
    ap.add_argument("--anomaly-every", type=float, default=0, help="segundos (reais) entre anomalias automáticas; 0 = desligado")
    ap.add_argument("--keys", default=os.getenv("DEVICE_KEYS_FILE", ""), help="secrets/device-keys.json para assinar as leituras")
    args = ap.parse_args()

    host, port, user, password = broker(args.mqtt)
    devices = [d.strip() for d in args.devices.split(",") if d.strip()]
    # Modo seguro: assina como os sensores (mesmo formato do firmware). Sem chave, manda sem assinatura.
    keys = load_device_keys(args.keys)
    boot = int(time.time())  # cada execução conta como uma religada: o contador sempre cresce
    missing = [d for d in devices if d not in keys]
    if keys and missing:
        print(f"[sim] aviso: sem chave para {missing}; essas leituras vão sem assinatura")
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"envmon-sim-{random.randint(0, 99999)}")
    if user:
        client.username_pw_set(user, password)
    for d in devices:
        client.will_set(f"envmon/{d}/status", "offline", qos=1, retain=True)
    def on_connect(_c, _u, _f, rc, _p):
        if rc.is_failure:
            # Senha errada / sem permissão: sem isto o simulador "publicaria" no vazio, calado.
            print(f"[sim] ERRO: o broker recusou a conexão ({rc}). Confira MQTT_SIMULATOR_PASSWORD no .env "
                  "e rode de novo scripts/setup-mqtt-security.sh", flush=True)
            os._exit(2)
        print(f"[sim] conectado ao broker{f' como {user}' if user else ''}", flush=True)

    client.on_connect = on_connect
    client.on_disconnect = lambda *_a: print("[sim] desconectado do broker; tentando de novo", flush=True)
    client.connect(host, port)
    client.loop_start()
    for d in devices:
        client.publish(f"envmon/{d}/status", "online", qos=1, retain=True)

    # Uma série de 2 dias por dispositivo, começando na hora atual do dia.
    start = time.time() % synthetic.DAY
    series = {d: synthetic.generate(days=2, interval_s=args.interval, seed=i + 1, start_ts=start)[1]
              for i, d in enumerate(devices)}
    offsets = {d: (i * 0.8, i * -3.0) for i, d in enumerate(devices)}  # cada cômodo é um pouco diferente
    events: dict[str, Event] = {}
    seq = 0
    next_auto = time.time() + args.anomaly_every if args.anomaly_every else float("inf")

    print(f"[sim] publicando {devices} em {args.mqtt} a cada {args.interval/args.speed:.2f}s. Teclas: s p h g + Enter")
    try:
        while True:
            if select.select([sys.stdin], [], [], 0)[0]:
                key = sys.stdin.readline().strip().lower()
                if key in KEYS:
                    target = random.choice(devices)
                    events[target] = Event(KEYS[key])
                    print(f"[sim] evento '{KEYS[key]}' em {target}")
            if time.time() >= next_auto:
                target = random.choice(devices)
                events[target] = Event(random.choice(list(KEYS.values())))
                print(f"[sim] evento automático '{events[target].kind}' em {target}")
                next_auto = time.time() + args.anomaly_every

            for d in devices:
                v = series[d][seq % len(series[d])].copy()
                v[0] += offsets[d][0]
                v[1] += offsets[d][1]
                if d in events and not events[d].apply(v):
                    del events[d]
                payload = {"deviceId": d, "boot": boot, "seq": seq, "temperature": round(float(v[0]), 2),
                           "humidity": round(float(np.clip(v[1], 0, 100)), 2), "pressure": round(float(v[2]), 2),
                           "rssi": random.randint(-70, -45), "uptimeMs": int(seq * args.interval * 1000)}
                message = sign_payload(keys[d], payload) if d in keys else json.dumps(payload)
                client.publish(f"envmon/{d}/telemetry", message)
            seq += 1
            time.sleep(args.interval / args.speed)
    except KeyboardInterrupt:
        for d in devices:
            client.publish(f"envmon/{d}/status", "offline", qos=1, retain=True)
        time.sleep(0.3)
        client.loop_stop()


if __name__ == "__main__":
    main()
