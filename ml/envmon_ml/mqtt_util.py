"""Conexão MQTT e assinatura das mensagens, compartilhadas por inferência, simulador e IDS."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
from pathlib import Path
from urllib.parse import urlparse


def broker(url: str) -> tuple[str, int, str | None, str | None]:
    """host, porta, usuário e senha. Usuário/senha vêm da URL ou de MQTT_USERNAME/MQTT_PASSWORD."""
    u = urlparse(url)
    user = u.username or None
    password = u.password or None
    if os.getenv("MQTT_PASSWORD"):
        user = os.getenv("MQTT_USERNAME") or user
        password = os.getenv("MQTT_PASSWORD")
    return u.hostname or "localhost", u.port or 1883, user, password


def sign_payload(key: bytes, body: dict) -> str:
    """Mesmo formato do firmware: HMAC-SHA256 dos bytes do JSON e ,"sig":"..." antes da chave final."""
    text = json.dumps(body, separators=(",", ":"))
    sig = hmac.new(key, text.encode(), hashlib.sha256).hexdigest()
    return f'{text[:-1]},"sig":"{sig}"}}'


def load_device_keys(path: str | os.PathLike | None) -> dict[str, bytes]:
    """Lê secrets/device-keys.json ({"sala": "<hex>"}). Arquivo ausente = sem assinatura."""
    if not path or not Path(path).is_file():
        return {}
    raw = json.loads(Path(path).read_text())
    return {k: bytes.fromhex(v) for k, v in raw.items() if isinstance(v, str)}
