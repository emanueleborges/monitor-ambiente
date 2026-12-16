"""Treina o detector de anomalias e exporta para TensorFlow Lite (LiteRT) com quantização int8.

Modelo: autoencoder denso. Ele aprende a "reconstruir" janelas de 1 minuto de
comportamento normal; quando a reconstrução erra muito, a janela é anômala.

Uso:
  # modelo inicial com dados sintéticos (não precisa de hardware)
  python train.py --synthetic-days 7

  # modelo com os SEUS dados, exportados do backend
  curl -o dados.csv "http://<ip-do-pi>/api/readings/export.csv?deviceId=sala"
  python train.py --csv dados.csv

No Pi, prefira o retreino automático (retrain.py), que baixa os dados sozinho,
compara com o modelo atual e só troca se o novo for melhor.
"""
from __future__ import annotations

import argparse
import csv
import json
from pathlib import Path

import numpy as np

from envmon_ml import synthetic
from envmon_ml.evaluation import evaluate, evaluate_synthetic
from envmon_ml.features import FEATURES, HISTORY
from envmon_ml.training import build_meta, fit, save_model


def load_csv(path: Path, interval_s: float) -> list[np.ndarray]:
    """Lê o CSV exportado e separa em trechos contínuos (sem buracos de conexão)."""
    rows = []
    with open(path, newline="") as f:
        for r in csv.DictReader(f):
            try:
                rows.append((float(r["ts"]), *(float(r[k]) for k in FEATURES)))
            except (KeyError, ValueError):
                continue
    if not rows:
        raise SystemExit(f"Nenhuma linha válida em {path}")
    return split_on_gaps(np.array(sorted(rows)), interval_s)


def split_on_gaps(arr: np.ndarray, interval_s: float) -> list[np.ndarray]:
    """arr: (N, 4) com ts na coluna 0. Retorna trechos contínuos de (n, 3)."""
    ts = arr[:, 0]
    if len(ts) and ts.max() > 1e11:  # milissegundos
        ts = ts / 1000
    gaps = np.where(np.diff(ts) > 3 * interval_s)[0]
    segments = np.split(arr[:, 1:], gaps + 1)
    return [s for s in segments if len(s) > HISTORY * 2]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--csv", type=Path, help="CSV exportado do backend (ts,temperature,humidity,pressure)")
    ap.add_argument("--synthetic-days", type=float, default=7)
    ap.add_argument("--interval", type=float, default=5, help="intervalo entre leituras, em segundos")
    ap.add_argument("--epochs", type=int, default=25)
    ap.add_argument("--quantile", type=float, default=0.999, help="quantil do erro normal usado como limiar")
    ap.add_argument("--margin", type=float, default=1.15, help="multiplicador de segurança do limiar")
    ap.add_argument("--out", type=Path, default=Path(__file__).parent / "models")
    args = ap.parse_args()

    if args.csv:
        segments = load_csv(args.csv, args.interval)
        source = f"csv:{args.csv.name}"
    else:
        _, values = synthetic.generate(days=args.synthetic_days, interval_s=args.interval)
        segments = [values]
        source = f"synthetic:{args.synthetic_days}d"
    print(f"[dados] {sum(len(s) for s in segments)} leituras em {len(segments)} trecho(s) ({source})")

    result = fit(segments, epochs=args.epochs, quantile=args.quantile, margin=args.margin)
    if args.csv:
        report = evaluate(result["predict"], result["norm"], result["threshold"], result["val_segments"], args.interval)
    else:
        report = evaluate_synthetic(result["predict"], result["norm"], result["threshold"], args.interval)
    print(f"[avaliação] {json.dumps(report, ensure_ascii=False)}")

    meta = build_meta(result, source, args.interval, report)
    save_model(args.out, result["model_bytes"], meta, keep_history=0)
    print(f"[ok] {args.out/'model.tflite'} ({meta['model_bytes']/1024:.1f} KB) + meta.json")


if __name__ == "__main__":
    main()
