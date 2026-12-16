"""Treina o detector de anomalias e exporta para TensorFlow Lite (LiteRT) com quantização int8.

Modelo: autoencoder denso. Ele aprende a "reconstruir" janelas de 1 minuto de
comportamento normal; quando a reconstrução erra muito, a janela é anômala.

Uso:
  # modelo inicial com dados sintéticos (não precisa de hardware)
  python train.py --synthetic-days 7

  # modelo com os SEUS dados, exportados do backend (recomendado após 3+ dias coletando)
  curl -o dados.csv "http://<ip-do-pi>/api/readings/export.csv?deviceId=sala"
  python train.py --csv dados.csv

Rode o treino no Mac/PC (TensorFlow) e copie a pasta models/ para o Pi.
O Pi só executa a inferência (LiteRT), que é leve.
"""
from __future__ import annotations

import argparse
import csv
import json
import time
from pathlib import Path

import numpy as np

from envmon_ml.features import (
    FEATURES,
    HISTORY,
    WINDOW,
    Normalizer,
    build_windows,
    feature_size,
    reconstruction_errors,
)
from envmon_ml import synthetic

CONSECUTIVE = 2  # janelas seguidas acima do limiar para disparar alerta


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
    arr = np.array(sorted(rows))
    ts = arr[:, 0]
    if ts.max() > 1e11:  # timestamps em milissegundos
        ts = ts / 1000
    gaps = np.where(np.diff(ts) > 3 * interval_s)[0]
    segments = np.split(arr[:, 1:], gaps + 1)
    return [s for s in segments if len(s) > HISTORY * 2]


def build_model(n_in: int):
    import tensorflow as tf

    inp = tf.keras.Input(shape=(n_in,))
    x = tf.keras.layers.Dense(32, activation="relu")(inp)
    x = tf.keras.layers.Dense(12, activation="relu")(x)
    x = tf.keras.layers.Dense(32, activation="relu")(x)
    out = tf.keras.layers.Dense(n_in, activation="linear")(x)
    model = tf.keras.Model(inp, out)
    model.compile(optimizer=tf.keras.optimizers.Adam(1e-3), loss="mse")
    return model


def to_tflite_int8(model, representative: np.ndarray) -> bytes:
    import tensorflow as tf

    conv = tf.lite.TFLiteConverter.from_keras_model(model)
    conv.optimizations = [tf.lite.Optimize.DEFAULT]

    def rep():
        for i in range(0, min(len(representative), 2000), 4):
            yield [representative[i : i + 1]]

    conv.representative_dataset = rep
    # Pesos e ativações em int8; entrada/saída continuam float32 para simplificar o serviço.
    conv.target_spec.supported_ops = [tf.lite.OpsSet.TFLITE_BUILTINS_INT8, tf.lite.OpsSet.TFLITE_BUILTINS]
    return conv.convert()


def tflite_predict(model_bytes: bytes, x: np.ndarray) -> np.ndarray:
    try:
        from ai_edge_litert.interpreter import Interpreter
    except ImportError:
        from tensorflow.lite import Interpreter  # type: ignore
    it = Interpreter(model_content=model_bytes)
    it.allocate_tensors()
    i_det, o_det = it.get_input_details()[0], it.get_output_details()[0]
    out = np.empty_like(x)
    for k in range(len(x)):
        it.set_tensor(i_det["index"], x[k : k + 1])
        it.invoke()
        out[k] = it.get_tensor(o_det["index"])[0]
    return out


def debounce(flags: np.ndarray, k: int) -> np.ndarray:
    """True só quando há k janelas seguidas acima do limiar."""
    run = np.zeros_like(flags, dtype=int)
    c = 0
    for i, f in enumerate(flags):
        c = c + 1 if f else 0
        run[i] = c
    return run >= k


def evaluate_synthetic(predict, norm: Normalizer, threshold: float, interval_s: float) -> dict:
    """Mede detecção em anomalias injetadas e falsos alarmes em dados limpos (dias nunca vistos)."""
    _, clean = synthetic.generate(days=2, interval_s=interval_s, seed=999)
    dirty, events = synthetic.inject_anomalies(clean, seed=123, count=40)

    def alarms(values):
        x = build_windows(values, norm)
        err, _ = reconstruction_errors(x, predict(x))
        return debounce(err > threshold, CONSECUTIVE)

    a_dirty = alarms(dirty)
    a_clean = alarms(clean)

    detected, per_kind, delays = 0, {}, []
    for s, e, kind in events:
        # o vetor j analisa a janela que termina na leitura HISTORY-1+j
        off = HISTORY - 1
        lo, hi = max(0, s - off), min(len(a_dirty), e + WINDOW - off)
        hits = np.flatnonzero(a_dirty[lo:hi])
        hit = len(hits) > 0
        detected += hit
        if hit:
            delays.append(((lo + hits[0] + off) - s) * interval_s)
        per_kind.setdefault(kind, [0, 0])
        per_kind[kind][0] += hit
        per_kind[kind][1] += 1

    hours = len(clean) * interval_s / 3600
    rising = np.sum(np.diff(a_clean.astype(int)) == 1) + int(a_clean[0])
    return {
        "events": len(events),
        "detected": int(detected),
        "detection_rate": round(detected / len(events), 3),
        "per_kind": {k: f"{v[0]}/{v[1]}" for k, v in per_kind.items()},
        "median_detection_delay_s": round(float(np.median(delays)), 1) if delays else None,
        "false_alarms_per_day": round(float(rising) / hours * 24, 2),
    }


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

    import tensorflow as tf

    tf.keras.utils.set_random_seed(42)

    if args.csv:
        segments = load_csv(args.csv, args.interval)
        source = f"csv:{args.csv.name}"
    else:
        _, values = synthetic.generate(days=args.synthetic_days, interval_s=args.interval)
        segments = [values]
        source = f"synthetic:{args.synthetic_days}d"

    allv = np.concatenate(segments)
    print(f"[dados] {len(allv)} leituras em {len(segments)} trecho(s) ({source})")

    # Divisão temporal: os últimos 20% de cada trecho viram validação (nada de embaralhar no tempo).
    train_parts, val_parts = [], []
    for seg in segments:
        cut = int(len(seg) * 0.8)
        train_parts.append(seg[:cut])
        val_parts.append(seg[cut:])
    norm = Normalizer.fit(np.concatenate(train_parts))
    x_train = np.concatenate([build_windows(s, norm) for s in train_parts if len(s) > HISTORY])
    x_val = np.concatenate([build_windows(s, norm) for s in val_parts if len(s) > HISTORY])
    print(f"[janelas] treino={len(x_train)} validação={len(x_val)} entrada={feature_size()} valores")

    model = build_model(feature_size())
    model.fit(
        x_train,
        x_train,
        validation_data=(x_val, x_val),
        epochs=args.epochs,
        batch_size=512,
        verbose=2,
        callbacks=[tf.keras.callbacks.EarlyStopping(patience=4, restore_best_weights=True)],
    )

    print("[export] convertendo para LiteRT int8...")
    tfl = to_tflite_int8(model, x_train)
    predict = lambda x: tflite_predict(tfl, x)  # noqa: E731

    # O limiar é calculado com o modelo QUANTIZADO, que é o que roda no Pi.
    val_err, _ = reconstruction_errors(x_val, predict(x_val))
    threshold = float(np.quantile(val_err, args.quantile) * args.margin)
    print(f"[limiar] erro normal p50={np.median(val_err):.4f} p{args.quantile*100:g}={np.quantile(val_err, args.quantile):.4f} -> limiar={threshold:.4f}")

    report = None
    if not args.csv:
        report = evaluate_synthetic(predict, norm, threshold, args.interval)
        print(f"[avaliação] {json.dumps(report, ensure_ascii=False)}")

    keras_err, _ = reconstruction_errors(x_val[:500], model.predict(x_val[:500], verbose=0))
    tfl_err, _ = reconstruction_errors(x_val[:500], predict(x_val[:500]))
    print(f"[quantização] erro médio keras={keras_err.mean():.4f} int8={tfl_err.mean():.4f}")

    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "model.tflite").write_bytes(tfl)
    meta = {
        "version": time.strftime("%Y%m%d-%H%M%S"),
        "source": source,
        "features": list(FEATURES),
        "window": WINDOW,
        "history": HISTORY,
        "interval_s": args.interval,
        "consecutive": CONSECUTIVE,
        "threshold": threshold,
        "normalizer": norm.to_dict(),
        "model_bytes": len(tfl),
        "train_windows": int(len(x_train)),
        "evaluation": report,
    }
    (args.out / "meta.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False))
    print(f"[ok] {args.out/'model.tflite'} ({len(tfl)/1024:.1f} KB) + meta.json")


if __name__ == "__main__":
    main()
