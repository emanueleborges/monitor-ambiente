"""Retreino automático do detector, no próprio Raspberry Pi.

Toda semana (padrão: domingo às 03:00):
  1. baixa da API as leituras reais dos últimos RETRAIN_DAYS dias de todos os sensores;
  2. remove os períodos de incidente (o modelo não pode aprender anomalia como "normal");
  3. treina um modelo candidato e o quantiza em int8;
  4. avalia o candidato e o modelo atual nos MESMOS dados recentes, que nenhum dos dois usou no treino:
     falsos alarmes por dia e detecção de anomalias injetadas;
  5. só troca se o candidato for pelo menos tão bom (regras em envmon_ml/evaluation.py);
  6. guarda o modelo anterior em history/ e avisa no Telegram.
O serviço de inferência percebe o arquivo novo e troca de modelo sozinho, sem reiniciar.

Uso:
  python retrain.py                 # fica rodando e retreina no horário agendado
  python retrain.py --now           # retreina agora e sai
  python retrain.py --now --dry-run # treina e compara, mas não troca o modelo
  python retrain.py --now --force   # troca mesmo que o candidato seja pior (cuidado)
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import logging
import os
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

from envmon_ml.evaluation import decide, evaluate, litert_predictor
from envmon_ml.features import FEATURES, HISTORY, Normalizer

log = logging.getLogger("retrain")
DAY_NAMES = ["segunda", "terça", "quarta", "quinta", "sexta", "sábado", "domingo"]

API = os.getenv("API_URL", "http://backend:3000").rstrip("/")
MODEL_DIR = Path(os.getenv("MODEL_DIR", "/models"))           # modelo ativo (volume, fora do git)
FALLBACK_DIR = Path(os.getenv("FALLBACK_MODEL_DIR", "/app/models"))  # modelo que vem no repositório
INTERVAL = float(os.getenv("INTERVAL_S", 5))
DAYS = float(os.getenv("RETRAIN_DAYS", 14))
MIN_DAYS = float(os.getenv("RETRAIN_MIN_DAYS", 3))
EPOCHS = int(os.getenv("RETRAIN_EPOCHS", 25))
WEEKDAY = int(os.getenv("RETRAIN_WEEKDAY", 6))  # 0 = segunda ... 6 = domingo
HOUR = int(os.getenv("RETRAIN_HOUR", 3))
TZ = ZoneInfo(os.getenv("TZ", "America/Sao_Paulo"))
ALERT_MARGIN_BEFORE_MS = 10 * 60_000  # ao redor de cada incidente também sai (a rampa antes do alerta)
ALERT_MARGIN_AFTER_MS = 2 * 60_000


# --------------------------------------------------------------------------- dados

def http_get(path: str, timeout: float = 60) -> bytes:
    with urllib.request.urlopen(f"{API}{path}", timeout=timeout) as r:
        return r.read()


def parse_csv(text: str) -> np.ndarray:
    rows = []
    for r in csv.DictReader(io.StringIO(text)):
        try:
            rows.append((float(r["ts"]), *(float(r[k]) for k in FEATURES)))
        except (KeyError, ValueError):
            continue
    return np.array(rows, dtype=np.float64).reshape(-1, 1 + len(FEATURES))


def remove_alert_periods(rows: np.ndarray, alerts: list[dict], now_ms: float) -> tuple[np.ndarray, int]:
    """Tira as leituras dentro de incidentes (com margem). Retorna (linhas limpas, quantas saíram)."""
    if not len(rows) or not alerts:
        return rows, 0
    keep = np.ones(len(rows), dtype=bool)
    ts = rows[:, 0]
    for a in alerts:
        start = a["startTs"] - ALERT_MARGIN_BEFORE_MS
        end = (a.get("endTs") or now_ms) + ALERT_MARGIN_AFTER_MS
        keep &= ~((ts >= start) & (ts <= end))
    return rows[keep], int((~keep).sum())


def split_on_gaps(rows: np.ndarray, interval_s: float) -> list[np.ndarray]:
    """Trechos contínuos (n, 3). Buracos de conexão ou de incidentes removidos quebram o trecho."""
    if not len(rows):
        return []
    gaps = np.where(np.diff(rows[:, 0] / 1000) > 3 * interval_s)[0]
    return [s[:, 1:] for s in np.split(rows, gaps + 1) if len(s) > HISTORY * 2]


def collect(now_ms: float) -> tuple[list[np.ndarray], dict]:
    devices = [d["id"] for d in json.loads(http_get("/api/devices"))]
    since = int(now_ms - DAYS * 86_400_000)
    segments: list[np.ndarray] = []
    info = {"devices": {}, "removed_in_alerts": 0}
    for dev in devices:
        q = urllib.parse.urlencode({"deviceId": dev, "from": since, "to": int(now_ms)})
        rows = parse_csv(http_get(f"/api/readings/export.csv?{q}", timeout=300).decode())
        alerts = json.loads(http_get(f"/api/alerts?{urllib.parse.urlencode({'deviceId': dev, 'limit': 500})}"))
        clean, removed = remove_alert_periods(rows, alerts, now_ms)
        segs = split_on_gaps(clean, INTERVAL)
        segments += segs
        info["devices"][dev] = {"readings": int(len(rows)), "usable": int(sum(len(s) for s in segs))}
        info["removed_in_alerts"] += removed
    info["days"] = round(sum(len(s) for s in segments) * INTERVAL / 86400, 1)
    return segments, info


# --------------------------------------------------------------------------- modelo atual

def current_model() -> tuple[bytes, dict, Path] | None:
    for d in (MODEL_DIR, FALLBACK_DIR):
        if (d / "meta.json").exists() and (d / "model.tflite").exists():
            return (d / "model.tflite").read_bytes(), json.loads((d / "meta.json").read_text()), d
    return None


def notify(text: str) -> None:
    try:
        req = urllib.request.Request(f"{API}/api/internal/notify", method="POST",
                                     data=json.dumps({"kind": "model_retrain", "text": text}).encode(),
                                     headers={"Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=15).read()
    except Exception as e:  # aviso não pode derrubar o retreino
        log.warning("não consegui avisar no Telegram: %s", e)


def pct(v):
    return "—" if v is None else f"{v:.0%}"


def per_day(v):
    return "—" if v is None else f"{v:.1f}".replace(".", ",")


# --------------------------------------------------------------------------- retreino

def run_once(dry_run: bool = False, force: bool = False) -> dict:
    from envmon_ml.training import build_meta, fit, save_model  # TensorFlow só é carregado aqui

    started = time.time()
    now_ms = time.time() * 1000
    segments, info = collect(now_ms)
    log.info("dados: %s dias utilizáveis de %s (%s leituras em incidentes removidas)",
             info["days"], ", ".join(info["devices"]) or "nenhum sensor", info["removed_in_alerts"])
    summary = {"at": int(time.time()), "data": info, "accepted": False}

    if info["days"] < MIN_DAYS:
        summary["reason"] = f"dados insuficientes: {info['days']} de {MIN_DAYS} dias"
        log.info(summary["reason"])
        write_summary(summary)
        return summary

    result = fit(segments, epochs=EPOCHS, verbose=0, log=log.info)
    holdout = result["val_segments"]
    cand_eval = evaluate(result["predict"], result["norm"], result["threshold"], holdout, INTERVAL)

    cur = current_model()
    cur_eval, cur_version = None, None
    if cur:
        cur_bytes, cur_meta, _ = cur
        cur_version = cur_meta.get("version")
        if cur_meta.get("history") == HISTORY:
            cur_eval = evaluate(litert_predictor(cur_bytes), Normalizer.from_dict(cur_meta["normalizer"]),
                                float(cur_meta["threshold"]), holdout, INTERVAL)
    accepted, reason = decide(cur_eval, cand_eval)
    if force and not accepted:
        accepted, reason = True, f"forçado (--force): {reason}"
    log.info("atual %s: %s | candidato: %s -> %s (%s)", cur_version, cur_eval, cand_eval,
             "APLICAR" if accepted else "MANTER", reason)

    summary.update(accepted=accepted and not dry_run, reason=reason, candidate=cand_eval, current=cur_eval,
                   current_version=cur_version, duration_s=round(time.time() - started))
    if accepted and not dry_run:
        meta = build_meta(result, f"auto:{'+'.join(info['devices'])}:{info['days']}d", INTERVAL, cand_eval,
                          extra={"data": info, "compared_with": cur_version, "current_evaluation": cur_eval})
        save_model(MODEL_DIR, result["model_bytes"], meta, keep_history=4)
        summary["new_version"] = meta["version"]
        log.info("modelo %s aplicado em %s", meta["version"], MODEL_DIR)

    write_summary(summary)
    head = ("🧠 <b>Modelo retreinado e aplicado</b>" if summary["accepted"]
            else "🧠 <b>Retreino: modelo atual mantido</b>" if not dry_run else "🧠 <b>Retreino de teste (dry-run)</b>")
    notify("\n".join([
        head,
        f"{info['days']:.1f} dias de dados reais de {', '.join(info['devices'])}".replace(".", ","),
        f"Falsos alarmes/dia: {per_day((cur_eval or {}).get('false_alarms_per_day'))} → {per_day(cand_eval.get('false_alarms_per_day'))}",
        f"Detecção: {pct((cur_eval or {}).get('detection_rate'))} → {pct(cand_eval.get('detection_rate'))}",
        f"Motivo: {reason}",
    ]))
    return summary


def write_summary(summary: dict) -> None:
    try:
        MODEL_DIR.mkdir(parents=True, exist_ok=True)
        (MODEL_DIR / "last_retrain.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False))
    except OSError as e:
        log.warning("não consegui gravar last_retrain.json: %s", e)


def next_run(now: datetime) -> datetime:
    target = now.replace(hour=HOUR, minute=0, second=0, microsecond=0) + timedelta(days=(WEEKDAY - now.weekday()) % 7)
    return target if target > now else target + timedelta(days=7)


def main() -> None:
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--now", action="store_true", help="retreina agora e sai")
    ap.add_argument("--dry-run", action="store_true", help="treina e compara, mas não troca o modelo")
    ap.add_argument("--force", action="store_true", help="troca o modelo mesmo que o candidato seja pior")
    args = ap.parse_args()

    if args.now:
        try:
            run_once(dry_run=args.dry_run, force=args.force)
        except PermissionError as e:
            raise SystemExit(f"sem permissão para gravar o modelo ({e}). Se o volume foi criado por uma versão antiga, "
                             "corrija o dono com: docker compose --profile retrain run --rm --user root retrainer "
                             "chown -R 10001:10001 /models")
        return

    log.info("retreino agendado: toda %s às %02d:00 (%s)", DAY_NAMES[WEEKDAY], HOUR, TZ.key)
    while True:
        when = next_run(datetime.now(TZ))
        log.info("próximo retreino: %s", when.strftime("%d/%m/%Y %H:%M"))
        while (wait := (when - datetime.now(TZ)).total_seconds()) > 0:
            time.sleep(min(wait, 3600))
        try:
            run_once()
        except Exception:
            log.exception("retreino falhou; tento de novo na próxima semana")


if __name__ == "__main__":
    main()
