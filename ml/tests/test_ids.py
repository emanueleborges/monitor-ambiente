"""IDS: parser do log real do Mosquitto 2.0.18, regras, Isolation Forest e ciclo de aprendizado."""
import numpy as np

from envmon_ml.ids_core import FEATURES, IdsConfig, IdsEngine, IsolationForest, LogParser, client_family, is_internal
from envmon_ml.mqtt_util import sign_payload

# Linhas copiadas do log do Mosquitto 2.0.18 (mosquitto.secure.conf)
LOG_OK = [
    "1797467983: New connection from 192.168.1.40:48996 on port 1883.",
    "1797467983: New client connected from 192.168.1.40:48996 as envmon-sala-a1b2c3 (p2, c1, k30, u'sala').",
]
LOG_FAIL = [
    "1797467983: New connection from 192.168.1.66:49008 on port 1883.",
    "1797467983: Client auto-75211A41-CFBA-2D56-B649-2541891B63E6 disconnected, not authorised.",
]


def test_parser_entende_o_log_real():
    p = LogParser()
    evs = [p.feed(line) for line in LOG_OK + LOG_FAIL + ["1797467983: Client envmon-sala-a1b2c3 disconnected."]]
    assert [e.kind if e else None for e in evs] == ["attempt", "connected", "attempt", "auth_fail", None]
    assert evs[1].user == "sala" and evs[1].client == "envmon-sala-a1b2c3"
    assert evs[3].ip == "192.168.1.66"  # IP da tentativa que falhou


def test_identidade_estavel_e_redes_internas():
    assert client_family("envmon-sala-a1b2c3d4") == "envmon-sala"
    assert client_family("envmon-backend-1234") == "envmon-backend"
    assert client_family("auto-75211A41-CFBA") == "auto"
    assert is_internal("172.18.0.5") and is_internal("127.0.0.1") and not is_internal("192.168.1.9")


def test_isolation_forest_separa_ponto_fora_do_padrao():
    rng = np.random.default_rng(1)
    X = rng.normal(size=(2000, 4))
    m = IsolationForest().fit(X)
    normal = m.score(X)
    assert m.score(np.array([[6, 6, 6, 6]]))[0] > np.quantile(normal, 0.999)


def engine(**kw):
    return IdsEngine(IdsConfig(learn_hours=0, min_samples=30, **kw), learn_started=0.0)


def test_forca_bruta_e_tempestade_de_conexoes():
    e = engine()
    alerts = []
    for i in range(6):
        alerts += e.on_log_line(f"New connection from 10.0.0.9:{4000 + i} on port 1883.", 100.0 + i)
        alerts += e.on_log_line("Client auto-X disconnected, not authorised.", 100.0 + i)
    kinds = [a.kind for a in alerts]
    assert kinds.count("brute_force") == 1  # anti-spam: um aviso, não seis
    assert alerts[kinds.index("brute_force")].detail["ip"] == "10.0.0.9"
    e2 = engine()
    storm = [a for i in range(25) for a in e2.on_log_line(f"New connection from 10.0.0.{i}:1 on port 1883.", 50.0)]
    assert [a.kind for a in storm] == ["connection_storm"]


def test_inundacao_por_sensor():
    e = engine(expected_per_min=12)
    out = [a for i in range(40) for a in e.on_message("envmon/sala/telemetry", 150, b"{}", 10.0 + i * 0.1)]
    assert [a.kind for a in out] == ["flood"]
    assert out[0].device == "sala" and out[0].detail["count"] == 37


def normal_minute(e, t0, rng):
    for i in range(12):
        for d in ("sala", "quarto"):
            e.on_message(f"envmon/{d}/telemetry", 140 + int(rng.integers(0, 10)), b"{}", t0 + i * 5)
            e.on_message(f"envmon/{d}/verified", 150, b"{}", t0 + i * 5)
    e.on_message("$SYS/broker/clients/connected", 3, b"5", t0 + 1)
    return e.tick(t0 + 60)


def normal_minute_no_tick(e, t0, rng):
    for i in range(12):
        for d in ("sala", "quarto"):
            e.on_message(f"envmon/{d}/telemetry", 140 + int(rng.integers(0, 10)), b"{}", t0 + i * 5)
    e.on_message("$SYS/broker/clients/connected", 3, b"5", t0 + 1)


def test_aprende_o_normal_e_acusa_minuto_estranho_com_explicacao():
    rng = np.random.default_rng(3)
    e = engine(consecutive=2)
    e.tick(0)
    t = 0.0
    for _ in range(40):
        normal_minute(e, t, rng)
        t += 60
    assert not e.learning and e.threshold is not None
    # minutos normais não alertam
    assert all(not normal_minute(e, t + 60 * k, rng)[0] for k in range(5))
    t += 300
    # tráfego estranho, mas abaixo das regras: muitas leituras descartadas + tópicos fora do projeto
    alerts = []
    for k in range(3):
        for i in range(30):
            e.on_message("envmon/_security/rejected", 60, b"{}", t + i)
            e.on_message("casa/porta/abrir", 10, b"1", t + i)
        alerts += e.tick(t + 60)[0]
        t += 60
    assert [a.kind for a in alerts] == ["anomaly"]  # dispara no 2º minuto seguido, uma vez
    assert any(x.startswith(("rejected", "odd_topics")) for x in alerts[0].detail["top"])


def test_cliente_e_ip_novos_so_depois_do_aprendizado():
    e = engine()
    line = "New client connected from 192.168.1.40:1 as envmon-sala-aa (p2, c1, k30, u'sala')."
    assert e.on_log_line(line, 1.0) == []  # aprendendo: só memoriza
    e.model, e.threshold = IsolationForest().fit(np.zeros((10, len(FEATURES)))), 1.0
    assert e.on_log_line(line, 2.0) == []  # já conhecido
    new = e.on_log_line("New client connected from 192.168.1.77:1 as hacker-1 (p2, c1, k30, u'simulator').", 3.0)
    assert sorted(a.kind for a in new) == ["new_client", "new_ip"]


def test_estado_persistido_em_json():
    e = engine()
    e.on_log_line("New client connected from 192.168.1.40:1 as x (p2, c1, k30, u'sala').", 1.0)
    e2 = engine()
    e2.load_state(e.state(), [(0.0, [0.0] * len(FEATURES), False), (60.0, [1.0], False)])
    assert e2.known_users == {"sala"} and e2.known_ips == {"192.168.1.40"}
    assert len(e2.history) == 1  # linha com número errado de atributos é descartada


def test_assinatura_python_igual_ao_firmware():
    # mesmo vetor do teste do backend (gerado pelo código C do firmware com mbedtls)
    body = {"deviceId": "sala", "boot": 3, "seq": 7, "temperature": 25.1}
    assert sign_payload(bytes.fromhex("ab" * 32), body).endswith(
        '"sig":"f60d5033fed7f7f7c1c18b5deeb77869119f0e8a27cd88ccfd41ac68c9e0e4e8"}')


def test_trafego_novo_estavel_vira_normal_mas_ataque_nao():
    rng = np.random.default_rng(4)
    e = engine(consecutive=2, adapt_hours=2)
    e.tick(0)
    t = 0.0
    for _ in range(40):
        normal_minute(e, t, rng)
        t += 60
    assert not e.learning
    e.known_users.add("sala")
    e.known_ips.add("192.168.1.40")  # sensor já conhecido: o que muda é só o comportamento
    kinds = []
    for _ in range(3 * 60):  # ESP32 com Wi-Fi ruim: reconecta 5x por minuto, o tempo todo
        normal_minute_no_tick(e, t, rng)
        for j in range(5):
            e.on_log_line(f"New connection from 192.168.1.40:{j} on port 1883.", t + 10 * j)
            e.on_log_line("New client connected from 192.168.1.40:1 as envmon-sala-aa (p2, c1, k30, u'sala').", t + 10 * j)
        kinds += [a.kind for a in e.tick(t + 60)[0]]
        t += 60
    assert kinds.count("anomaly") == 1 and kinds.count("adapted") == 1
    # força bruta (regra) durante um desvio impede que ele seja aceito como normal
    e2 = engine(consecutive=2, adapt_hours=1)
    e2.tick(0)
    t = 0.0
    for _ in range(40):
        normal_minute(e2, t, rng)
        t += 60
    kinds = []
    for k in range(90):
        for i in range(30):
            e2.on_message("envmon/_security/rejected", 60, b"{}", t + i)
        if k == 10:
            for j in range(6):
                kinds += [a.kind for a in e2.on_log_line(f"New connection from 10.0.0.9:{j} on port 1883.", t + 5)]
                kinds += [a.kind for a in e2.on_log_line("Client auto-X disconnected, not authorised.", t + 5)]
        kinds += [a.kind for a in e2.tick(t + 60)[0]]
        t += 60
    assert "adapted" not in kinds and "brute_force" in kinds
