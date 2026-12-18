"""Simulador de ataques contra o SEU próprio broker, para ver as defesas funcionando.

Use só na sua rede, no seu Raspberry Pi. Cada ataque deve aparecer na aba Segurança do painel
e no Telegram (assinatura rejeitada pelo backend ou detecção do IDS).

  python attack_sim.py brute    --mqtt mqtt://192.168.1.9:1883              senhas erradas em sequência
  python attack_sim.py storm    --mqtt mqtt://192.168.1.9:1883              muitas conexões em 1 minuto
  python attack_sim.py spoof    --device sala --user simulator --password X leitura falsa (sem assinatura / assinatura errada)
  python attack_sim.py replay   --device sala --user simulator --password X  --sub-user ids --sub-password Y
                                                                              captura uma leitura real e reenvia
  python attack_sim.py flood    --device sala --user simulator --password X 150 leituras em 1 minuto
  python attack_sim.py newclient --user simulator --password X               cliente que o IDS nunca viu

Dentro do Docker (com as senhas do .env):
  docker compose run --rm ids python attack_sim.py brute --mqtt mqtt://mosquitto:1883
"""
from __future__ import annotations

import argparse
import json
import random
import threading
import time

import paho.mqtt.client as mqtt

from envmon_ml.mqtt_util import broker


def connect(host: str, port: int, user: str | None, password: str | None, client_id: str) -> mqtt.Client:
    c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=client_id)
    if user:
        c.username_pw_set(user, password)
    ok = threading.Event()
    result = {}

    def on_connect(_c, _u, _f, rc, _p):
        result["rc"] = rc
        ok.set()

    c.on_connect = on_connect
    c.connect(host, port, keepalive=30)
    c.loop_start()
    ok.wait(5)
    if "rc" not in result or result["rc"].is_failure:
        c.loop_stop()
        raise ConnectionError(f"conexão recusada: {result.get('rc', 'sem resposta')}")
    return c


def reading(device: str, **extra) -> dict:
    return {"deviceId": device, "boot": 1, "seq": random.randint(0, 1000), "temperature": 55.0,
            "humidity": 5.0, "pressure": 1010.0, "rssi": -40, "uptimeMs": 1, **extra}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("attack", choices=["brute", "storm", "spoof", "replay", "flood", "newclient"])
    ap.add_argument("--mqtt", default="mqtt://localhost:1883")
    ap.add_argument("--device", default="sala")
    ap.add_argument("--user", default=None, help="credenciais para publicar (ex.: simulator)")
    ap.add_argument("--password", default=None)
    ap.add_argument("--sub-user", default=None, help="replay: credenciais para capturar a leitura real (ex.: ids)")
    ap.add_argument("--sub-password", default=None)
    ap.add_argument("--count", type=int, default=0, help="quantidade (padrão depende do ataque)")
    a = ap.parse_args()
    host, port, env_user, env_pass = broker(a.mqtt)
    user, password = a.user or env_user, a.password or env_pass
    topic = f"envmon/{a.device}/telemetry"

    if a.attack == "brute":
        n = a.count or 8
        for i in range(n):
            try:
                connect(host, port, "admin", f"senha{i}", f"atk-brute-{i}").disconnect()
                print(f"[{i + 1}/{n}] ATENÇÃO: a senha 'senha{i}' funcionou!")
            except ConnectionError as e:
                print(f"[{i + 1}/{n}] recusado ({e})")
            time.sleep(0.3)
    elif a.attack == "storm":
        n = a.count or 30
        for i in range(n):
            try:
                connect(host, port, user, password, f"atk-storm-{i}").disconnect()
            except ConnectionError:
                pass
        print(f"{n} conexões abertas e fechadas")
    else:
        c = connect(host, port, user, password, f"atk-{a.attack}-{random.randint(0, 9999)}")
        if a.attack == "spoof":
            c.publish(topic, json.dumps(reading(a.device))).wait_for_publish(3)
            forged = json.dumps(reading(a.device))[:-1] + ',"sig":"' + "0" * 64 + '"}'
            c.publish(topic, forged).wait_for_publish(3)
            print(f"2 leituras falsas enviadas para {topic} (sem assinatura e com assinatura inventada)")
        elif a.attack == "replay":
            captured: list[bytes] = []
            sub = connect(host, port, a.sub_user or user, a.sub_password or password, "atk-replay-listen")
            got = threading.Event()
            sub.on_message = lambda _c, _u, m: (captured.append(m.payload), got.set())
            sub.subscribe(topic)
            print(f"esperando uma leitura real em {topic}...")
            if not got.wait(30):
                raise SystemExit("nenhuma leitura em 30 s: o sensor está ligado?")
            time.sleep(1)
            for _ in range(a.count or 3):
                c.publish(topic, captured[0]).wait_for_publish(3)
            print(f"leitura real reenviada {a.count or 3}x: {captured[0][:80]!r}...")
            sub.disconnect()
        elif a.attack == "flood":
            n = a.count or 150
            for i in range(n):
                c.publish(topic, json.dumps(reading(a.device, seq=i)))
                time.sleep(0.05)
            print(f"{n} mensagens em {topic}")
        elif a.attack == "newclient":
            time.sleep(2)
            print("conectado como um cliente novo; veja a aba Segurança (o IDS precisa já ter terminado o aprendizado)")
        time.sleep(0.5)
        c.disconnect()
        c.loop_stop()


if __name__ == "__main__":
    main()
