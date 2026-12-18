"""Sentinela (observabilidade com IA): leitura do Pi, previsão, limites físicos e anomalia."""
import numpy as np

from envmon_ml.sentinel_core import (NAMES, Sentinel, SentinelConfig, cpu_pct, cpu_times, decode_throttled,
                                     eta_to_limit, human_duration, mem_pct)

MEMINFO = "MemTotal:        8245000 kB\nMemFree:          358000 kB\nMemAvailable:    3250000 kB\n"


def test_leitura_do_pi():
    a = cpu_times("cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 2 3 4")
    b = cpu_times("cpu  150 0 150 900 0 0 0 0 0 0\n")
    assert round(cpu_pct(a, b)) == 50 and cpu_pct(None, b) is None
    assert round(mem_pct(MEMINFO)) == 61
    assert decode_throttled(0x50005) == (["subtensão (fonte fraca)", "CPU freada"], ["subtensão", "CPU freada"])


def test_previsao_de_tendencia():
    t = np.arange(0, 1200, 60.0)
    assert round(eta_to_limit(t, 60 + t / 60, 80, 2) / 60) == 1   # sobe 1 °C/min, está em 79: ~1 min
    assert eta_to_limit(t, np.full(len(t), 60.0), 80, 2) is None  # estável
    rng = np.random.default_rng(0)
    assert eta_to_limit(t, 60 + rng.normal(0, 0.3, len(t)), 80, 2) is None  # só ruído
    assert human_duration(3 * 86400) == "3,0 dias" and human_duration(720) == "12 min"


def normal(rng, cpu=12.0):
    return {"cpu_pct": cpu + rng.normal(0, 3), "mem_pct": 58 + rng.normal(0, 1), "temp_c": 55 + rng.normal(0, 1),
            "load1": 0.6 + abs(rng.normal(0, 0.2)), "disk_pct": 40.0, "api_p95_ms": 9 + abs(rng.normal(0, 3)),
            "api_rpm": 30 + rng.normal(0, 5), "api_errors_pct": 0.0, "mqtt_rpm": 48 + rng.normal(0, 2),
            "inference_p95_ms": 0.3 + abs(rng.normal(0, 0.05)), "loop_lag_ms": 11 + abs(rng.normal(0, 1)),
            "backend_mem_mb": 95 + rng.normal(0, 2), "targets_down": 0.0, "stale_devices": 0.0}


def trained(minutes=200, **kw):
    rng = np.random.default_rng(1)
    s = Sentinel(SentinelConfig(learn_hours=0, min_samples=150, **kw), learn_started=0.0)
    t = 0.0
    for _ in range(minutes):
        s.observe(t, normal(rng))
        t += 60
    return s, rng, t


def test_aprende_e_fica_quieto_no_normal():
    s, rng, t = trained()
    assert not s.learning
    alerts = []
    for _ in range(600):
        alerts += s.observe(t, normal(rng))
        t += 60
    assert [a for a in alerts if a.kind == "anomaly"] == []


def test_api_lenta_e_explicada_em_portugues():
    s, rng, t = trained()
    alerts = []
    for _ in range(4):
        v = normal(rng)
        v.update(api_p95_ms=900, loop_lag_ms=400)  # backend travando (ex.: SQLite sem índice)
        alerts += s.observe(t, v)
        t += 60
    a = [x for x in alerts if x.kind == "anomaly"]
    assert len(a) == 1  # 3 minutos seguidos, um aviso
    labels = [x["metric"] for x in a[0].detail["top"]]
    assert "api_p95_ms" in labels and "loop_lag_ms" in labels
    assert "normal" in a[0].detail["top"][0]["text"]
    rec = s.observe(t, normal(rng))
    assert [x.kind for x in rec] == ["recovered"]


def test_sensores_parados_mesmo_sem_cpu_mudar():
    s, rng, t = trained()
    kinds = []
    for _ in range(4):
        v = normal(rng)
        v.update(stale_devices=2, mqtt_rpm=0)  # foi o caso real: simulador parado após o reboot
        kinds += [a.kind for a in s.observe(t, v)]
        t += 60
    assert "anomaly" in kinds


def test_limites_fisicos_valem_desde_o_inicio_e_sem_spam():
    s = Sentinel(SentinelConfig(learn_hours=24), learn_started=0.0)
    v = {n: None for n in NAMES}
    v["temp_c"] = 83.0
    a1 = s.observe(0, v, throttled=0x1)
    a2 = s.observe(60, v, throttled=0x1)
    assert sorted(a.kind for a in a1) == ["pi_hot", "pi_power"] and a2 == []
    assert "fonte" in [a for a in a1 if a.kind == "pi_power"][0].detail["hint"]


def test_previsao_de_aquecimento_antes_do_limite():
    s = Sentinel(SentinelConfig(learn_hours=24), learn_started=0.0)
    kinds = []
    for i in range(12):
        v = {n: None for n in NAMES}
        v["temp_c"] = 66 + i * 1.0  # +1 °C por minuto
        kinds += [a.title for a in s.observe(i * 60.0, v) if a.kind == "forecast"]
    assert kinds and "80" in kinds[0] and "min" in kinds[0]


def test_prometheus_desligado_nao_quebra():
    rng = np.random.default_rng(2)
    s = Sentinel(SentinelConfig(learn_hours=0, min_samples=150), learn_started=0.0)
    for i in range(200):
        v = {k: (val if k in ("cpu_pct", "mem_pct", "temp_c", "load1", "disk_pct") else None) for k, val in normal(rng).items()}
        s.observe(i * 60.0, v)
    assert not s.learning
    assert s.used.sum() == 5
    states = {h["metric"]: h["state"] for h in s.health()}
    assert states["api_p95_ms"] == "unknown" and states["cpu_pct"] in ("ok", "warning")


def test_mudanca_permanente_vira_novo_normal_e_ia_volta_a_vigiar():
    s, rng, t = trained(adapt_hours=2)
    kinds = []
    for _ in range(3 * 60):  # backend passou a usar mais memória de vez (ex.: versão nova)
        v = normal(rng)
        v["backend_mem_mb"] = 260 + rng.normal(0, 2)
        kinds += [a.kind for a in s.observe(t, v)]
        t += 60
    assert kinds.count("anomaly") == 1 and kinds.count("adapted") == 1
    assert kinds.index("adapted") > kinds.index("anomaly")
    quiet = []
    for _ in range(60):  # novo normal: silêncio
        v = normal(rng)
        v["backend_mem_mb"] = 260 + rng.normal(0, 2)
        quiet += [a.kind for a in s.observe(t, v)]
        t += 60
    assert quiet == []
    later = []
    for _ in range(4):  # e um problema de verdade depois continua sendo pego
        v = normal(rng)
        v.update(backend_mem_mb=260, api_p95_ms=900, loop_lag_ms=400)
        later += [a.kind for a in s.observe(t, v)]
        t += 60
    assert "anomaly" in later


def test_nao_adapta_se_houve_limite_fisico_no_meio():
    s, rng, t = trained(adapt_hours=1)
    kinds = []
    for i in range(90):
        v = normal(rng)
        v["backend_mem_mb"] = 260
        if i == 30:
            v["temp_c"] = 85.0  # limite físico durante o episódio: não é "novo normal"
        kinds += [a.kind for a in s.observe(t, v)]
        t += 60
    assert "adapted" not in kinds
