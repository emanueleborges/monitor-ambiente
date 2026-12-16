"""Engenharia de atributos compartilhada entre treino e inferência.

Cada amostra de entrada do modelo é uma janela de WINDOW leituras (1 minuto),
com três "canais" por grandeza:
  - nível:     valor z-normalizado (valores fora do padrão);
  - variação:  diferença entre leituras consecutivas (picos e degraus);
  - desvio:    distância da janela até a média dos 10 minutos ANTERIORES a ela
               (rampas lentas, como porta aberta ou um aparelho esquentando o ambiente).

Treino e inferência PRECISAM usar exatamente estas funções, por isso elas ficam num só lugar.
"""
from __future__ import annotations

from dataclasses import dataclass, asdict
import numpy as np

FEATURES = ("temperature", "humidity", "pressure")
WINDOW = 12     # 12 leituras x 5 s = 1 minuto analisado
BASELINE = 120  # 120 leituras x 5 s = 10 minutos de referência antes da janela
HISTORY = WINDOW + BASELINE  # leituras necessárias para a primeira inferência (11 min)


@dataclass
class Normalizer:
    level_mean: list[float]
    level_std: list[float]
    delta_mean: list[float]
    delta_std: list[float]
    dev_mean: list[float]
    dev_std: list[float]

    @classmethod
    def fit(cls, values: np.ndarray) -> "Normalizer":
        """values: matriz (N, 3) de leituras em ordem temporal."""
        eps = 1e-6
        deltas = np.diff(values, axis=0)
        devs = _deviations(values)
        return cls(
            level_mean=values.mean(axis=0).tolist(),
            level_std=(values.std(axis=0) + eps).tolist(),
            delta_mean=deltas.mean(axis=0).tolist(),
            delta_std=(deltas.std(axis=0) + eps).tolist(),
            dev_mean=devs.mean(axis=0).tolist(),
            dev_std=(devs.std(axis=0) + eps).tolist(),
        )

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> "Normalizer":
        return cls(**d)


def _baseline_means(values: np.ndarray) -> np.ndarray:
    """Média dos BASELINE valores antes de cada janela. Linha j -> janela que começa em BASELINE + j."""
    c = np.vstack([np.zeros((1, values.shape[1])), np.cumsum(values, axis=0)])
    n = len(values) - HISTORY + 1
    starts = np.arange(n)
    return (c[starts + BASELINE] - c[starts]) / BASELINE


def _deviations(values: np.ndarray) -> np.ndarray:
    """Desvios (valor - média de referência) de todas as janelas, empilhados (para o ajuste)."""
    if len(values) < HISTORY:
        return np.zeros((1, values.shape[1]))
    base = _baseline_means(values)
    idx = np.arange(len(base))[:, None] + BASELINE + np.arange(WINDOW)[None, :]
    return (values[idx] - base[:, None, :]).reshape(-1, values.shape[1])


def feature_size() -> int:
    return len(FEATURES) * (WINDOW + (WINDOW - 1) + WINDOW)


def history_to_vector(history: np.ndarray, norm: Normalizer) -> np.ndarray:
    """Converte as últimas HISTORY leituras (HISTORY, 3) no vetor de entrada do modelo."""
    base = history[:BASELINE].mean(axis=0)
    win = history[BASELINE:]
    return vectorize(win, base, norm)


def vectorize(win: np.ndarray, base: np.ndarray, norm: Normalizer) -> np.ndarray:
    """win: (WINDOW, 3) leituras analisadas; base: (3,) média de referência."""
    lv = (win - np.asarray(norm.level_mean)) / np.asarray(norm.level_std)
    dv = (np.diff(win, axis=0) - np.asarray(norm.delta_mean)) / np.asarray(norm.delta_std)
    ev = (win - base - np.asarray(norm.dev_mean)) / np.asarray(norm.dev_std)
    # Agrupado por grandeza (temperatura: nível, variação, desvio; depois umidade...)
    # para calcular o erro de cada grandeza e explicar o alerta.
    parts = []
    for i in range(len(FEATURES)):
        parts += [lv[:, i], dv[:, i], ev[:, i]]
    return np.concatenate(parts).astype(np.float32)


def feature_slices() -> dict[str, slice]:
    """Posições de cada grandeza dentro do vetor de entrada."""
    out, start = {}, 0
    per = WINDOW + (WINDOW - 1) + WINDOW
    for name in FEATURES:
        out[name] = slice(start, start + per)
        start += per
    return out


def build_windows(values: np.ndarray, norm: Normalizer, stride: int = 1) -> np.ndarray:
    """Gera todos os vetores de uma série contínua (N, 3) -> (M, feature_size).
    O vetor de índice j corresponde à janela que termina na leitura HISTORY - 1 + j."""
    if len(values) < HISTORY:
        return np.empty((0, feature_size()), dtype=np.float32)
    base = _baseline_means(values)
    idx = np.arange(0, len(base), stride)
    return np.stack([vectorize(values[j + BASELINE : j + HISTORY], base[j], norm) for j in idx])


def reconstruction_errors(x: np.ndarray, x_hat: np.ndarray) -> tuple[np.ndarray, dict[str, np.ndarray]]:
    """Erro quadrático médio total e por grandeza."""
    sq = (x - x_hat) ** 2
    total = sq.mean(axis=1)
    per = {name: sq[:, s].mean(axis=1) for name, s in feature_slices().items()}
    return total, per
