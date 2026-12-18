"""IDS do tráfego MQTT: lógica pura (sem rede nem arquivos), testável.

Duas camadas:
  1. Regras para ataques conhecidos, que disparam na hora: força bruta de senha, tempestade de
     conexões, sensor inundando o broker, cliente ou IP nunca vistos.
  2. IA (Isolation Forest em numpy): aprende como é o tráfego de um minuto normal na sua casa
     (conexões, mensagens, tamanhos, rejeições...) e acusa minutos fora do padrão que as regras
     não cobrem. Treina sozinha depois do período de aprendizado, sem rótulos.
"""
from __future__ import annotations

import ipaddress
import math
import re
from collections import Counter, defaultdict
from dataclasses import dataclass, field

import numpy as np

# ---------------------------------------------------------------- log do Mosquitto 2.x

_TS = r"^(?:(?P<ts>\d{9,11}): )?"
RE_NEW_CONN = re.compile(_TS + r"New connection from (?P<ip>[0-9a-fA-F.:\[\]]+?):(?P<port>\d+) on port \d+\.")
RE_CONNECTED = re.compile(
    _TS + r"New client connected from (?P<ip>[0-9a-fA-F.:\[\]]+?):\d+ as (?P<client>\S+) \((?P<flags>[^)]*)\)\."
)
RE_NOT_AUTH = re.compile(_TS + r"Client (?P<client>\S+) disconnected, not authori[sz]ed\.")
RE_USER = re.compile(r"u'(?P<user>[^']*)'")


@dataclass
class LogEvent:
    kind: str  # attempt | connected | auth_fail
    ts: float | None
    ip: str | None = None
    client: str | None = None
    user: str | None = None


class LogParser:
    """Converte linhas do log em eventos. A linha de "não autorizado" não traz o IP, então ele vem
    da última tentativa de conexão ainda sem resposta (o broker registra as duas em sequência)."""

    def __init__(self) -> None:
        self._pending: list[str] = []

    def feed(self, line: str) -> LogEvent | None:
        line = line.strip()
        if m := RE_CONNECTED.match(line):
            ip = clean_ip(m["ip"])
            self._drop_pending(ip)
            u = RE_USER.search(m["flags"])
            return LogEvent("connected", _ts(m), ip, m["client"], u["user"] if u else None)
        if m := RE_NEW_CONN.match(line):
            ip = clean_ip(m["ip"])
            self._pending.append(ip)
            del self._pending[:-50]
            return LogEvent("attempt", _ts(m), ip)
        if m := RE_NOT_AUTH.match(line):
            ip = self._pending.pop() if self._pending else None
            return LogEvent("auth_fail", _ts(m), ip, m["client"])
        return None

    def _drop_pending(self, ip: str) -> None:
        for i in range(len(self._pending) - 1, -1, -1):
            if self._pending[i] == ip:
                del self._pending[i]
                return


def _ts(m: re.Match) -> float | None:
    return float(m["ts"]) if m["ts"] else None


def clean_ip(ip: str) -> str:
    return ip.strip("[]")


def is_internal(ip: str | None) -> bool:
    """Loopback e redes do Docker (172.16.0.0/12): mudam a cada reinício, não contam como 'IP novo'."""
    if not ip:
        return True
    try:
        a = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return a.is_loopback or a in ipaddress.ip_network("172.16.0.0/12")


def client_family(client: str | None) -> str:
    """Identidade estável do cliente: tira sufixos aleatórios (pid, MAC, UUID do mosquitto_pub)."""
    if not client:
        return "?"
    if client.startswith("auto-"):
        return "auto"
    return re.sub(r"([-_][0-9a-fA-F]{2,})+$", "", client) or client


# ---------------------------------------------------------------- atributos por minuto

FEATURES = [
    "attempts",        # tentativas de conexão
    "connects",        # conexões aceitas
    "auth_fail",       # senhas erradas
    "distinct_ips",    # IPs diferentes que tentaram conectar
    "telemetry",       # leituras recebidas (todos os sensores)
    "max_device_rate", # leituras do sensor mais ativo
    "devices",         # sensores que mandaram leitura
    "avg_bytes",       # tamanho médio das leituras
    "rejected",        # leituras descartadas pelo backend (assinatura/replay)
    "odd_topics",      # mensagens fora dos tópicos do projeto
    "clients",         # clientes conectados ($SYS)
]


@dataclass
class Minute:
    start: int
    attempts: int = 0
    connects: int = 0
    auth_fail: int = 0
    ips: set = field(default_factory=set)
    per_device: Counter = field(default_factory=Counter)
    bytes_total: int = 0
    rejected: int = 0
    odd_topics: int = 0
    clients: float = 0.0
    flagged: bool = False  # alguma regra disparou neste minuto (fica fora do treino)

    def vector(self) -> np.ndarray:
        tel = sum(self.per_device.values())
        return np.array([
            self.attempts, self.connects, self.auth_fail, len(self.ips), tel,
            max(self.per_device.values(), default=0), len(self.per_device),
            self.bytes_total / tel if tel else 0.0, self.rejected, self.odd_topics, self.clients,
        ], dtype=np.float64)


TELEMETRY_TOPIC = re.compile(r"^envmon/([a-zA-Z0-9_-]{1,32})/(telemetry|status|verified|anomaly)$")
INTERNAL_TOPIC = re.compile(r"^envmon/_(inference|security|ids|sentinel)/[a-z]+$")

# ---------------------------------------------------------------- Isolation Forest (numpy)


def _c(n: float) -> float:
    """Comprimento médio de uma busca sem sucesso numa árvore binária com n itens (Liu et al., 2008)."""
    if n <= 1:
        return 0.0
    if n == 2:
        return 1.0
    return 2.0 * (math.log(n - 1) + 0.5772156649) - 2.0 * (n - 1) / n


class IsolationForest:
    """Isolation Forest enxuto: pontos fáceis de isolar com cortes aleatórios são anomalias.
    Pontuação em (0, 1]; perto de 1 = muito anômalo, ~0.5 ou menos = normal."""

    def __init__(self, n_trees: int = 100, sample: int = 256, seed: int = 7):
        self.n_trees, self.sample, self.seed = n_trees, sample, seed
        self.trees: list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = []
        self.psi = 0

    def fit(self, X: np.ndarray) -> "IsolationForest":
        rng = np.random.default_rng(self.seed)
        n = len(X)
        self.psi = min(self.sample, n)
        limit = math.ceil(math.log2(max(self.psi, 2)))
        self.trees = []
        for _ in range(self.n_trees):
            idx = rng.choice(n, self.psi, replace=False)
            self.trees.append(self._build(X[idx], limit, rng))
        return self

    @staticmethod
    def _build(X: np.ndarray, limit: int, rng):
        feat, thr, left, right, size = [], [], [], [], []

        def node(rows: np.ndarray, depth: int) -> int:
            i = len(feat)
            feat.append(-1); thr.append(0.0); left.append(-1); right.append(-1); size.append(len(rows))
            if depth >= limit or len(rows) <= 1:
                return i
            lo, hi = rows.min(axis=0), rows.max(axis=0)
            usable = np.flatnonzero(hi > lo)
            if not len(usable):
                return i
            f = int(rng.choice(usable))
            t = float(rng.uniform(lo[f], hi[f]))
            mask = rows[:, f] < t
            feat[i], thr[i] = f, t
            left[i] = node(rows[mask], depth + 1)
            right[i] = node(rows[~mask], depth + 1)
            return i

        node(X, 0)
        return (np.array(feat), np.array(thr), np.array(left), np.array(right), np.array(size))

    def score(self, X: np.ndarray) -> np.ndarray:
        X = np.atleast_2d(X)
        rows = np.arange(len(X))
        depth_sum = np.zeros(len(X))
        c_leaf_cache: dict[int, np.ndarray] = {}
        for t, (feat, thr, left, right, size) in enumerate(self.trees):
            if t not in c_leaf_cache:
                c_leaf_cache[t] = np.array([_c(s) for s in size])
            node = np.zeros(len(X), dtype=np.int64)
            depth = np.zeros(len(X))
            # Todas as linhas descem a árvore juntas (vetorizado): no máximo log2(256) = 8 passos.
            while True:
                inner = feat[node] >= 0
                if not inner.any():
                    break
                n = node[inner]
                go_left = X[rows[inner], feat[n]] < thr[n]
                node[inner] = np.where(go_left, left[n], right[n])
                depth[inner] += 1
            depth_sum += depth + c_leaf_cache[t][node]
        return 2.0 ** (-(depth_sum / len(self.trees)) / _c(self.psi))


# ---------------------------------------------------------------- motor do IDS


@dataclass
class Alert:
    kind: str
    key: str  # o que se repete (IP, sensor...) para o anti-spam
    device: str | None = None
    detail: dict = field(default_factory=dict)


@dataclass
class IdsConfig:
    brute_force_per_min: int = 5
    storm_per_min: int = 20
    expected_per_min: float = 12.0  # ESP32 a cada 5 s
    flood_factor: float = 3.0
    learn_hours: float = 24.0
    min_samples: int = 120
    quantile: float = 0.995
    margin: float = 1.05
    consecutive: int = 2
    # Tráfego fora do padrão por tanto tempo, sem nenhuma regra de ataque disparando, vira o novo
    # normal (ex.: sensor novo, simulador ligado). Mais conservador que a sentinela: é segurança.
    adapt_hours: float = 12.0
    # Atributo bem acima do maior valor visto no aprendizado (em log: ln 4 ~ 4x). Cobre o ponto cego
    # do Isolation Forest: atributo que ficou constante no treino (ex.: 0 rejeições) não vira corte.
    range_log: float = math.log(4)
    cooldown_s: float = 300.0
    history_minutes: int = 7 * 24 * 60


class IdsEngine:
    def __init__(self, cfg: IdsConfig | None = None, learn_started: float | None = None):
        self.cfg = cfg or IdsConfig()
        self.parser = LogParser()
        self.minute: Minute | None = None
        self.history: list[tuple[float, list[float], bool]] = []  # (início, atributos, sinalizado)
        self.known_users: set[str] = set()
        self.known_families: set[str] = set()
        self.known_ips: set[str] = set()
        self.learn_started = learn_started
        self.model: IsolationForest | None = None
        self.threshold: float | None = None
        self.mean = np.zeros(len(FEATURES))
        self.std = np.ones(len(FEATURES))
        self.hi = np.zeros(len(FEATURES))
        self.streak = 0
        self.episode_start: float | None = None
        self.episode_rule_hits = 0
        self.last_score: float | None = None
        self._auth_fail_by_ip: dict[str, list[float]] = defaultdict(list)
        self._attempts: list[float] = []
        self._last_alert: dict[str, float] = {}

    # ---------- estado
    @property
    def learning(self) -> bool:
        return self.model is None

    def learn_progress(self, now: float) -> float:
        if not self.learning:
            return 1.0
        started = now if self.learn_started is None else self.learn_started
        by_time = (now - started) / (self.cfg.learn_hours * 3600) if self.cfg.learn_hours > 0 else 1.0
        clean = sum(1 for *_, f in self.history if not f)
        return float(min(1.0, by_time, clean / self.cfg.min_samples))

    # ---------- entradas
    def _bucket(self, ts: float) -> Minute:
        start = int(ts // 60) * 60
        if self.minute is None:
            self.minute = Minute(start)
        return self.minute

    def on_log_line(self, line: str, now: float) -> list[Alert]:
        ev = self.parser.feed(line)
        if ev is None:
            return []
        ts = now  # o horário do log tem só segundos e o relógio é o mesmo; usar "agora" evita minuto atrasado
        m = self._bucket(ts)
        alerts: list[Alert] = []
        if ev.kind == "attempt":
            m.attempts += 1
            if ev.ip:
                m.ips.add(ev.ip)
            self._attempts = [t for t in self._attempts if ts - t < 60] + [ts]
            if len(self._attempts) >= self.cfg.storm_per_min:
                alerts.append(Alert("connection_storm", "storm", detail={"count": len(self._attempts)}))
        elif ev.kind == "auth_fail":
            m.auth_fail += 1
            ip = ev.ip or "?"
            lst = self._auth_fail_by_ip[ip] = [t for t in self._auth_fail_by_ip[ip] if ts - t < 60] + [ts]
            if len(lst) >= self.cfg.brute_force_per_min:
                alerts.append(Alert("brute_force", ip, detail={"ip": ip, "count": len(lst)}))
        elif ev.kind == "connected":
            m.connects += 1
            alerts += self._identity(ev)
        return self._emit(alerts)

    def _identity(self, ev: LogEvent) -> list[Alert]:
        """Cliente ou IP que nunca apareceu. Durante o aprendizado, só memoriza."""
        fam = client_family(ev.client)
        ident_user = ev.user or ""
        new_user = bool(ident_user) and ident_user not in self.known_users
        new_family = not ident_user and fam not in self.known_families
        new_ip = bool(ev.ip) and not is_internal(ev.ip) and ev.ip not in self.known_ips
        if ident_user:
            self.known_users.add(ident_user)
        else:
            self.known_families.add(fam)
        if ev.ip and not is_internal(ev.ip):
            self.known_ips.add(ev.ip)
        if self.learning:
            return []
        out = []
        detail = {"ip": ev.ip or "?", "clientId": ev.client or "?", **({"username": ident_user} if ident_user else {})}
        if new_user or new_family:
            out.append(Alert("new_client", f"c:{ident_user or fam}", detail=detail))
        if new_ip:
            out.append(Alert("new_ip", f"ip:{ev.ip}", detail=detail))
        return out

    def on_message(self, topic: str, size: int, payload: bytes, now: float) -> list[Alert]:
        m = self._bucket(now)
        if topic.startswith("$SYS/"):
            if topic == "$SYS/broker/clients/connected":
                try:
                    m.clients = float(payload.decode())
                except ValueError:
                    pass
            return []
        if topic == "envmon/_security/rejected":
            m.rejected += 1
            return []
        if INTERNAL_TOPIC.match(topic):
            return []
        t = TELEMETRY_TOPIC.match(topic)
        if not t:
            m.odd_topics += 1
            return []
        device, kind = t.groups()
        if kind != "telemetry":
            return []
        m.per_device[device] += 1
        m.bytes_total += size
        n = m.per_device[device]
        limit = self.cfg.expected_per_min * self.cfg.flood_factor
        if n > limit:
            return self._emit([Alert("flood", f"flood:{device}", device=device,
                                     detail={"count": n, "expected": int(self.cfg.expected_per_min)})])
        return []

    # ---------- fechamento de cada minuto
    def tick(self, now: float) -> tuple[list[Alert], dict | None]:
        """Chamado a cada segundo. Quando o minuto vira, avalia e guarda o minuto que terminou."""
        if self.minute is None:
            self.minute = Minute(int(now // 60) * 60)
            return [], None
        if now < self.minute.start + 60:
            return [], None
        done, self.minute = self.minute, Minute(int(now // 60) * 60)
        done.clients = done.clients or self._last_clients()
        self.minute.clients = done.clients
        vec = done.vector()
        alerts: list[Alert] = []
        if self.model is not None:
            score = float(self.model.score(self._x(vec))[0])
            self.last_score = score
            excess = self.range_excess(vec)
            if score > self.threshold or excess > self.cfg.range_log:
                self.streak += 1
                if self.episode_start is None:
                    self.episode_start, self.episode_rule_hits = float(done.start), 0
                self.episode_rule_hits += int(self._minute_flagged)
                if self.streak == self.cfg.consecutive:
                    alerts.append(Alert("anomaly", "anomaly", detail={
                        "score": round(score, 3), "top": self.explain(vec), "beyondLearned": round(excess, 2)}))
                done.flagged = True
            else:
                self.streak = 0
                self.episode_start = None
        # código no histórico: 0 = limpo (entra no treino), 1 = desvio da IA, 2 = regra de ataque
        code = 2 if self._minute_flagged else (1 if done.flagged else 0)
        self._minute_flagged = False
        self.history.append((float(done.start), vec.tolist(), code))
        del self.history[: -self.cfg.history_minutes]
        if (self.model is not None and self.episode_start is not None and self.episode_rule_hits == 0
                and done.start + 60 - self.episode_start >= self.cfg.adapt_hours * 3600):
            alerts.append(self._adapt(vec, done.start + 60))
        if self.learning and self.learn_progress(now) >= 1.0:
            self.fit()
        return self._emit(alerts), {"start": done.start, "features": dict(zip(FEATURES, vec.tolist())), "score": self.last_score}

    _minute_flagged = False

    def _last_clients(self) -> float:
        return self.history[-1][1][FEATURES.index("clients")] if self.history else 0.0

    # ---------- modelo
    @staticmethod
    def _x(v: np.ndarray) -> np.ndarray:
        return np.log1p(np.maximum(np.atleast_2d(v), 0))

    def _adapt(self, vec: np.ndarray, now: float) -> Alert:
        """Aceita o desvio longo, sem sinal de ataque, como o novo normal do tráfego."""
        top = self.explain(vec)
        start = self.episode_start or now
        self.history = [(t, f, 0 if (c == 1 and t >= start) else c) for t, f, c in self.history]
        self.fit()
        self.episode_start = None
        return Alert("adapted", "adapted", detail={"hours": round((now - start) / 3600, 1), "top": top})

    def fit(self) -> bool:
        rows = np.array([f for _, f, flagged in self.history if not flagged], dtype=np.float64)
        if len(rows) < self.cfg.min_samples:
            return False
        X = self._x(rows)
        model = IsolationForest().fit(X)
        scores = model.score(X)
        self.model = model
        self.threshold = float(np.quantile(scores, self.cfg.quantile) * self.cfg.margin)
        self.mean, self.std = X.mean(axis=0), X.std(axis=0) + 0.05
        self.hi = X.max(axis=0)
        self.streak = 0
        return True

    def range_excess(self, vec: np.ndarray) -> float:
        """Quanto o atributo mais alto passou do máximo aprendido (em escala log)."""
        return float(np.max(self._x(vec)[0] - self.hi, initial=0.0))

    def explain(self, vec: np.ndarray, top: int = 3) -> list[str]:
        """Atributos mais distantes do normal (em desvios-padrão), para a mensagem do alerta."""
        z = np.abs((self._x(vec)[0] - self.mean) / self.std)
        order = np.argsort(-z)[:top]
        return [f"{FEATURES[i]}={vec[i]:g}" for i in order if z[i] > 2]

    # ---------- anti-spam
    def _emit(self, alerts: list[Alert]) -> list[Alert]:
        out = []
        now_key = self.minute.start if self.minute else 0
        for a in alerts:
            if a.kind not in ("anomaly", "adapted"):  # só regras de ataque tiram o minuto do treino
                self._minute_flagged = True
            k = f"{a.kind}:{a.key}"
            last = self._last_alert.get(k)
            if last is not None and now_key - last < self.cfg.cooldown_s:
                continue
            self._last_alert[k] = now_key
            out.append(a)
        return out

    # ---------- persistência (JSON simples; nada de pickle)
    def state(self) -> dict:
        return {
            "learn_started": self.learn_started,
            "known_users": sorted(self.known_users),
            "known_families": sorted(self.known_families),
            "known_ips": sorted(self.known_ips),
        }

    def load_state(self, st: dict, history: list[tuple[float, list[float], bool]]) -> None:
        self.learn_started = st.get("learn_started") or self.learn_started
        self.known_users = set(st.get("known_users", []))
        self.known_families = set(st.get("known_families", []))
        self.known_ips = set(st.get("known_ips", []))
        self.history = [h for h in history if len(h[1]) == len(FEATURES)][-self.cfg.history_minutes:]
