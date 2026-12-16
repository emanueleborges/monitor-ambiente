"""Testes do detector que roda no Raspberry Pi, com o modelo LiteRT int8 do repositório."""
import json
from pathlib import Path

import numpy as np
import pytest

import service
from envmon_ml import synthetic
from envmon_ml.features import HISTORY, feature_size

MODELS = Path(__file__).resolve().parents[1] / "models"


@pytest.fixture
def detector(monkeypatch):
    clock = {"t": 0.0}
    monkeypatch.setattr(service.time, "time", lambda: clock["t"])
    d = service.Detector(MODELS)
    return d, clock


def run(detector, values):
    d, clock = detector
    out = []
    for i, v in enumerate(values):
        clock["t"] = i * 5.0
        out.append(d.process("sala", dict(temperature=v[0], humidity=v[1], pressure=v[2])))
    return out


def test_modelo_do_repositorio_e_consistente():
    meta = json.loads((MODELS / "meta.json").read_text())
    assert meta["history"] == HISTORY
    assert (MODELS / "model.tflite").stat().st_size == meta["model_bytes"]
    assert meta["model_bytes"] < 64 * 1024, "modelo deve continuar minúsculo"
    assert meta["threshold"] > 0


def test_aquece_antes_de_analisar(detector):
    _, v = synthetic.generate(days=0.05, seed=21)
    res = run(detector, v[: HISTORY + 5])
    assert all(r is None for r in res[: HISTORY - 1])
    assert all(r is not None for r in res[HISTORY:])


def test_sem_falso_alarme_em_dados_normais(detector):
    _, v = synthetic.generate(days=0.25, seed=22)  # 6 horas que o modelo nunca viu
    res = [r for r in run(detector, v) if r]
    alarms = sum(r["isAnomaly"] for r in res)
    assert alarms <= 2, f"{alarms} leituras em alerta em 6 h de dados limpos"


@pytest.mark.parametrize("kind", ["spike", "door_open", "heater", "pressure_glitch"])
def test_detecta_cada_tipo_de_evento(detector, kind):
    _, v = synthetic.generate(days=0.1, seed=23)
    v = v.copy()
    s = HISTORY + 200
    length = {"spike": 2, "door_open": 36, "heater": 60, "pressure_glitch": 3}[kind]
    ramp = np.linspace(0, 1, length)
    if kind == "spike":
        v[s : s + length, 0] += 5
    elif kind == "door_open":
        v[s : s + length, 1] += 14 * ramp
        v[s : s + length, 0] += 1.5 * ramp
    elif kind == "heater":
        v[s : s + length, 0] += 5 * ramp
    else:
        v[s : s + length, 2] += 6
    res = run(detector, v)
    hits = [i for i, r in enumerate(res) if r and r["isAnomaly"] and s <= i <= s + length + 12]
    assert hits, f"evento {kind} não detectado"
    first = res[hits[0]]
    assert first["source"] == "model"
    assert first["reason"].startswith("padrão anormal de")


def test_regra_de_sensor_valor_impossivel(detector):
    d, _ = detector
    r = d.process("sala", dict(temperature=150, humidity=50, pressure=1010))
    assert r["isAnomaly"] and r["source"] == "sensor"


def test_regra_de_sensor_travado(detector):
    _, v = synthetic.generate(days=0.05, seed=24)
    frozen = np.vstack([v[:HISTORY], np.repeat(v[HISTORY : HISTORY + 1], 20, axis=0)])
    res = run(detector, frozen)
    assert any(r and r["source"] == "sensor" and "congeladas" in r["reason"] for r in res)


def test_saida_tem_o_formato_que_o_backend_espera(detector):
    _, v = synthetic.generate(days=0.05, seed=25)
    r = [x for x in run(detector, v[: HISTORY + 1]) if x][-1]
    assert set(r) >= {"deviceId", "ts", "score", "threshold", "isAnomaly", "source", "reason", "components", "modelVersion"}
    assert set(r["components"]) == {"temperature", "humidity", "pressure"}
    assert feature_size() > 0
