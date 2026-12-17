"""Avaliação de modelos (sem TensorFlow: só LiteRT + numpy).

Usado pelo treino manual (train.py), pelo retreino automático (retrain.py) e pelos testes.
As duas métricas que decidem se um modelo é bom:
  - falsos alarmes por dia, em dados limpos que o modelo não viu;
  - taxa de detecção de anomalias injetadas nesses mesmos dados.
"""
from __future__ import annotations

from typing import Callable

import numpy as np

from . import synthetic
from .features import HISTORY, WINDOW, Normalizer, build_windows, reconstruction_errors

CONSECUTIVE = 2  # janelas seguidas acima do limiar para disparar alerta (igual ao serviço)

Predict = Callable[[np.ndarray], np.ndarray]


def litert_predictor(model_bytes: bytes) -> Predict:
    try:
        from ai_edge_litert.interpreter import Interpreter
    except ImportError:  # ambiente com TensorFlow completo
        from tensorflow.lite import Interpreter  # type: ignore
    it = Interpreter(model_content=model_bytes)
    it.allocate_tensors()
    i_idx, o_idx = it.get_input_details()[0]["index"], it.get_output_details()[0]["index"]

    def predict(x: np.ndarray) -> np.ndarray:
        out = np.empty_like(x)
        for k in range(len(x)):
            it.set_tensor(i_idx, x[k : k + 1])
            it.invoke()
            out[k] = it.get_tensor(o_idx)[0]
        return out

    return predict


def debounce(flags: np.ndarray, k: int = CONSECUTIVE) -> np.ndarray:
    """True só quando há k janelas seguidas acima do limiar."""
    run = np.zeros(len(flags), dtype=int)
    c = 0
    for i, f in enumerate(flags):
        c = c + 1 if f else 0
        run[i] = c
    return run >= k


def _alarms(values: np.ndarray, predict: Predict, norm: Normalizer, threshold: float) -> np.ndarray:
    x = build_windows(values, norm)
    if len(x) == 0:
        return np.zeros(0, dtype=bool)
    err, _ = reconstruction_errors(x, predict(x))
    return debounce(err > threshold)


def evaluate(predict: Predict, norm: Normalizer, threshold: float, clean_segments: list[np.ndarray],
             interval_s: float = 5, seed: int = 123, events_per_day: float = 20) -> dict:
    """Falsos alarmes nos trechos limpos e detecção de anomalias injetadas neles."""
    hours = 0.0
    rising = 0
    events_total = detected = 0
    delays: list[float] = []
    per_kind: dict[str, list[int]] = {}
    for i, clean in enumerate(clean_segments):
        if len(clean) < HISTORY * 3:
            continue
        a_clean = _alarms(clean, predict, norm, threshold)
        hours += len(clean) * interval_s / 3600
        if len(a_clean):
            rising += int(np.sum(np.diff(a_clean.astype(int)) == 1) + int(a_clean[0]))

        n_events = max(4, int(len(clean) * interval_s / 86400 * events_per_day))
        n_events = min(n_events, max(1, (len(clean) - 1000) // 400))
        if n_events < 1 or len(clean) < 1500:
            continue
        dirty, events = synthetic.inject_anomalies(clean, seed=seed + i, count=n_events)
        a_dirty = _alarms(dirty, predict, norm, threshold)
        off = HISTORY - 1
        for s, e, kind in events:
            lo, hi = max(0, s - off), min(len(a_dirty), e + WINDOW - off)
            hits = np.flatnonzero(a_dirty[lo:hi])
            hit = len(hits) > 0
            events_total += 1
            detected += hit
            if hit:
                delays.append(((lo + hits[0] + off) - s) * interval_s)
            per_kind.setdefault(kind, [0, 0])
            per_kind[kind][0] += hit
            per_kind[kind][1] += 1

    return {
        "hours": round(hours, 1),
        "events": events_total,
        "detected": int(detected),
        "detection_rate": round(detected / events_total, 3) if events_total else None,
        "per_kind": {k: f"{v[0]}/{v[1]}" for k, v in per_kind.items()},
        "median_detection_delay_s": round(float(np.median(delays)), 1) if delays else None,
        "false_alarms_per_day": round(rising / hours * 24, 2) if hours else None,
    }


def evaluate_synthetic(predict: Predict, norm: Normalizer, threshold: float, interval_s: float = 5) -> dict:
    """Avaliação padrão com 2 dias sintéticos que o modelo nunca viu (40 eventos)."""
    _, clean = synthetic.generate(days=2, interval_s=interval_s, seed=999)
    return evaluate(predict, norm, threshold, [clean], interval_s, seed=123, events_per_day=20)


# --------------------------------------------------------------------------- decisão

DEFAULT_RULES = {
    "min_detection": 0.85,        # o candidato precisa detectar pelo menos 85% dos eventos
    "max_detection_drop": 0.05,   # e não pode piorar mais que 5 pontos em relação ao atual
    "max_false_alarms": 3.0,      # no máximo 3 falsos alarmes por dia
    "false_alarm_slack": 0.5,     # pode ter até +0,5/dia a mais que o atual (ruído da medição)
}


def decide(current: dict | None, candidate: dict, rules: dict | None = None) -> tuple[bool, str]:
    """Aplica o candidato só se ele for pelo menos tão bom quanto o modelo atual."""
    r = {**DEFAULT_RULES, **(rules or {})}
    det, fa = candidate.get("detection_rate"), candidate.get("false_alarms_per_day")
    if det is None or fa is None:
        return False, "dados insuficientes para avaliar o candidato"
    if det < r["min_detection"]:
        return False, f"detecção do candidato baixa demais ({det:.0%} < {r['min_detection']:.0%})"
    if fa > r["max_false_alarms"]:
        return False, f"candidato com falsos alarmes demais ({fa:.1f}/dia)"
    if current and current.get("detection_rate") is not None:
        if det < current["detection_rate"] - r["max_detection_drop"]:
            return False, f"detecção piorou ({current['detection_rate']:.0%} → {det:.0%})"
        if current.get("false_alarms_per_day") is not None and fa > current["false_alarms_per_day"] + r["false_alarm_slack"]:
            return False, f"falsos alarmes aumentaram ({current['false_alarms_per_day']:.1f} → {fa:.1f}/dia)"
    return True, "candidato igual ou melhor que o modelo atual"
