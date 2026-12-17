"""Lógica do retreino automático que não depende de TensorFlow (roda no CI)."""
import json
import os
import shutil
import time
from datetime import datetime
from zoneinfo import ZoneInfo

import numpy as np

import retrain
import service
from envmon_ml.evaluation import decide
from envmon_ml.features import HISTORY


def rows_every_5s(n, start_ms=0):
    ts = start_ms + np.arange(n) * 5000
    return np.column_stack([ts, np.full(n, 28.0), np.full(n, 70.0), np.full(n, 1010.0)])


def test_remove_os_periodos_de_incidente_com_margem():
    rows = rows_every_5s(1000)
    alert = {"startTs": 2_000_000, "endTs": 2_100_000}
    clean, removed = retrain.remove_alert_periods(rows, [alert], now_ms=10**9)
    ts = clean[:, 0]
    assert removed > 0
    lo, hi = alert["startTs"] - retrain.ALERT_MARGIN_BEFORE_MS, alert["endTs"] + retrain.ALERT_MARGIN_AFTER_MS
    assert not np.any((ts >= lo) & (ts <= hi)), "nenhuma leitura do incidente (nem da margem) sobra"
    assert len(clean) + removed == len(rows)


def test_incidente_ainda_aberto_vai_ate_agora():
    rows = rows_every_5s(1000)
    clean, _ = retrain.remove_alert_periods(rows, [{"startTs": 4_000_000, "endTs": None}], now_ms=4_995_000)
    assert clean[:, 0].max() < 4_000_000 - retrain.ALERT_MARGIN_BEFORE_MS + 1


def test_buraco_nos_dados_quebra_o_trecho():
    a, b = rows_every_5s(HISTORY * 3), rows_every_5s(HISTORY * 3, start_ms=10**8)
    segs = retrain.split_on_gaps(np.vstack([a, b]), 5)
    assert len(segs) == 2 and all(s.shape[1] == 3 for s in segs)
    assert retrain.split_on_gaps(rows_every_5s(10), 5) == [], "trechos curtos demais são descartados"


def test_decisao_so_troca_se_o_candidato_for_tao_bom_quanto_o_atual():
    cur = {"detection_rate": 0.95, "false_alarms_per_day": 0.5}
    assert decide(cur, {"detection_rate": 0.96, "false_alarms_per_day": 0.4})[0]
    assert decide(None, {"detection_rate": 0.9, "false_alarms_per_day": 1.0})[0], "sem modelo atual comparável"
    ok, why = decide(cur, {"detection_rate": 0.80, "false_alarms_per_day": 0.1})
    assert not ok and "detecção" in why
    ok, why = decide(cur, {"detection_rate": 0.97, "false_alarms_per_day": 2.0})
    assert not ok and "falsos alarmes" in why
    assert not decide(cur, {"detection_rate": None, "false_alarms_per_day": None})[0]


def test_agenda_semanal(monkeypatch):
    tz = ZoneInfo("America/Manaus")
    monkeypatch.setattr(retrain, "WEEKDAY", 6)
    monkeypatch.setattr(retrain, "HOUR", 3)
    wed = datetime(2026, 12, 16, 19, 0, tzinfo=tz)  # quarta-feira
    assert retrain.next_run(wed) == datetime(2026, 12, 20, 3, 0, tzinfo=tz)
    sun_after = datetime(2026, 12, 20, 4, 0, tzinfo=tz)
    assert retrain.next_run(sun_after) == datetime(2026, 12, 27, 3, 0, tzinfo=tz)


def test_inferencia_troca_de_modelo_sem_perder_o_historico(tmp_path):
    repo = retrain.Path(service.__file__).parent / "models"
    active = tmp_path / "models"
    holder = service.ModelHolder([active, repo])
    assert holder.dir == repo, "sem modelo retreinado, usa o do repositório"
    holder.det.process("sala", dict(temperature=28, humidity=70, pressure=1010))
    assert "sala" in holder.det.devices

    # o retreino grava um modelo novo na pasta ativa
    active.mkdir()
    shutil.copy2(repo / "model.tflite", active / "model.tflite")
    meta = json.loads((repo / "meta.json").read_text())
    meta.update(version="novo-teste", source="auto:sala:3d", trained_at=int(time.time()))
    (active / "meta.json").write_text(json.dumps(meta))

    assert holder.check() is True
    assert holder.dir == active and holder.det.meta["version"] == "novo-teste"
    assert "sala" in holder.det.devices, "estado dos sensores reaproveitado: sem novo aquecimento"
    assert holder.check() is False, "não recarrega o mesmo arquivo de novo"
    assert holder.status()["source"] == "auto:sala:3d"


def test_modelo_novo_invalido_mantem_o_atual(tmp_path):
    repo = retrain.Path(service.__file__).parent / "models"
    active = tmp_path / "models"
    holder = service.ModelHolder([active, repo])
    active.mkdir()
    shutil.copy2(repo / "model.tflite", active / "model.tflite")
    meta = json.loads((repo / "meta.json").read_text())
    meta["history"] = HISTORY + 1  # incompatível com o código atual
    (active / "meta.json").write_text(json.dumps(meta))
    os.utime(active / "meta.json")
    assert holder.check() is False
    assert holder.dir == repo
