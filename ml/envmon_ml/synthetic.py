"""Gerador de dados sintéticos de um ambiente interno.

Serve para três coisas:
  1. treinar um modelo inicial antes de você ter dias de dados reais;
  2. avaliar o modelo com anomalias conhecidas (injetadas);
  3. alimentar o simulador MQTT, para testar tudo sem hardware.

O padrão imita um ambiente interno de clima quente e úmido: ciclo diário de
temperatura, umidade inversamente correlacionada e a "maré atmosférica"
semidiurna da pressão (dois picos por dia), mais ruído do sensor.
"""
from __future__ import annotations

import numpy as np

DAY = 24 * 3600


def generate(days: float = 7, interval_s: float = 5, seed: int = 42, start_ts: float = 0.0) -> tuple[np.ndarray, np.ndarray]:
    """Retorna (timestamps em segundos, valores (N, 3): temperatura, umidade, pressão)."""
    rng = np.random.default_rng(seed)
    n = int(days * DAY / interval_s)
    t = start_ts + np.arange(n) * interval_s
    phase = 2 * np.pi * ((t % DAY) / DAY)

    # Componentes lentos (random walk suavizado): o clima muda de um dia para outro.
    def slow_walk(scale: float, smooth: int) -> np.ndarray:
        # Gera com folga e usa só a parte "válida" da convolução: sem efeito de borda nas pontas.
        w = np.cumsum(rng.normal(0, scale, n + smooth - 1))
        k = np.ones(smooth) / smooth
        w = np.convolve(w, k, mode="valid")
        return w - w.mean()

    temp = 28.0 + 2.2 * np.sin(phase - 2 * np.pi * 9 / 24) + 0.6 * slow_walk(0.01, 721) + rng.normal(0, 0.04, n)
    hum = 72.0 - 7.0 * np.sin(phase - 2 * np.pi * 9 / 24) + 2.0 * slow_walk(0.02, 721) + rng.normal(0, 0.25, n)
    press = 1010.0 + 1.1 * np.sin(2 * phase - 2 * np.pi * 10 / 24) + 1.5 * slow_walk(0.005, 1441) + rng.normal(0, 0.04, n)
    hum = np.clip(hum, 0, 100)
    return t, np.stack([temp, hum, press], axis=1)


def inject_anomalies(values: np.ndarray, seed: int = 7, count: int = 40) -> tuple[np.ndarray, list[tuple[int, int, str]]]:
    """Injeta eventos anômalos realistas. Retorna (valores alterados, [(início, fim, tipo)])."""
    rng = np.random.default_rng(seed)
    v = values.copy()
    n = len(v)
    events: list[tuple[int, int, str]] = []
    kinds = ["spike", "door_open", "heater", "pressure_glitch"]
    starts = np.sort(rng.choice(np.arange(500, n - 500), size=count, replace=False))
    for i, s in enumerate(starts):
        kind = kinds[i % len(kinds)]
        if kind == "spike":  # leitura espúria / interferência
            e = s + 2
            v[s:e, 0] += rng.choice([-1, 1]) * rng.uniform(3, 6)
        elif kind == "door_open":  # porta aberta: entra ar úmido, a temperatura sobe
            e = s + 36  # 3 minutos
            ramp = np.linspace(0, 1, e - s)
            v[s:e, 1] += 14 * ramp
            v[s:e, 0] += 1.5 * ramp
        elif kind == "heater":  # equipamento esquentando o ambiente rápido
            e = s + 60  # 5 minutos
            v[s:e, 0] += np.linspace(0, 5, e - s)
        else:  # falha de leitura da pressão
            e = s + 3
            v[s:e, 2] += rng.choice([-1, 1]) * rng.uniform(4, 8)
        events.append((int(s), int(e), kind))
    return v, events
