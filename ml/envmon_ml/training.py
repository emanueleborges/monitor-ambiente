"""Treino do autoencoder e exportação para LiteRT int8 (precisa de TensorFlow)."""
from __future__ import annotations

import json
import os
import shutil
import time
from pathlib import Path

import numpy as np

from .evaluation import CONSECUTIVE, litert_predictor
from .features import FEATURES, HISTORY, WINDOW, Normalizer, build_windows, feature_size, reconstruction_errors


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


def split_segments(segments: list[np.ndarray], val_fraction: float = 0.2) -> tuple[list[np.ndarray], list[np.ndarray]]:
    """Divisão temporal: o fim de cada trecho vira validação (nada de embaralhar no tempo)."""
    train, val = [], []
    for seg in segments:
        cut = int(len(seg) * (1 - val_fraction))
        train.append(seg[:cut])
        val.append(seg[cut:])
    return train, val


def fit(segments: list[np.ndarray], epochs: int = 25, quantile: float = 0.999, margin: float = 1.15,
        max_windows: int = 250_000, seed: int = 42, verbose: int = 2, log=print) -> dict:
    """Treina, quantiza e calibra o limiar com o modelo int8 (o que roda no Pi)."""
    import tensorflow as tf

    tf.keras.utils.set_random_seed(seed)
    train_parts, val_parts = split_segments(segments)
    norm = Normalizer.fit(np.concatenate(train_parts))
    x_train = np.concatenate([build_windows(s, norm) for s in train_parts if len(s) > HISTORY])
    x_val = np.concatenate([build_windows(s, norm) for s in val_parts if len(s) > HISTORY])
    # Janelas vizinhas são quase iguais: com muitos dias, pular algumas não perde informação
    # e deixa o treino no Pi bem mais rápido.
    if len(x_train) > max_windows:
        x_train = x_train[:: int(np.ceil(len(x_train) / max_windows))]
    log(f"[janelas] treino={len(x_train)} validação={len(x_val)} entrada={feature_size()} valores")

    model = build_model(feature_size())
    model.fit(x_train, x_train, validation_data=(x_val, x_val), epochs=epochs, batch_size=512, verbose=verbose,
              callbacks=[tf.keras.callbacks.EarlyStopping(patience=4, restore_best_weights=True)])

    log("[export] convertendo para LiteRT int8...")
    tfl = to_tflite_int8(model, x_train)
    predict = litert_predictor(tfl)
    val_err, _ = reconstruction_errors(x_val, predict(x_val))
    threshold = float(np.quantile(val_err, quantile) * margin)
    log(f"[limiar] p50={np.median(val_err):.4f} p{quantile*100:g}={np.quantile(val_err, quantile):.4f} -> {threshold:.4f}")
    return {"model_bytes": tfl, "norm": norm, "threshold": threshold, "train_windows": int(len(x_train)),
            "predict": predict, "val_segments": val_parts}


def build_meta(result: dict, source: str, interval_s: float, evaluation: dict | None, extra: dict | None = None) -> dict:
    return {
        "version": time.strftime("%Y%m%d-%H%M%S"),
        "trained_at": int(time.time()),
        "source": source,
        "features": list(FEATURES),
        "window": WINDOW,
        "history": HISTORY,
        "interval_s": interval_s,
        "consecutive": CONSECUTIVE,
        "threshold": result["threshold"],
        "normalizer": result["norm"].to_dict(),
        "model_bytes": len(result["model_bytes"]),
        "train_windows": result["train_windows"],
        "evaluation": evaluation,
        **(extra or {}),
    }


def save_model(out_dir: Path, model_bytes: bytes, meta: dict, keep_history: int = 4) -> None:
    """Grava de forma atômica: o serviço de inferência nunca lê um modelo pela metade.
    O modelo anterior vai para out_dir/history/<versão>/ (mantém os últimos `keep_history`)."""
    out_dir.mkdir(parents=True, exist_ok=True)
    old_meta = out_dir / "meta.json"
    if keep_history > 0 and old_meta.exists() and (out_dir / "model.tflite").exists():
        try:
            old_version = json.loads(old_meta.read_text()).get("version", "anterior")
        except ValueError:
            old_version = "anterior"
        hist = out_dir / "history" / old_version
        hist.mkdir(parents=True, exist_ok=True)
        shutil.copy2(out_dir / "model.tflite", hist / "model.tflite")
        shutil.copy2(old_meta, hist / "meta.json")
        versions = sorted(p for p in (out_dir / "history").iterdir() if p.is_dir())
        for p in versions[:-keep_history]:
            shutil.rmtree(p, ignore_errors=True)

    tmp_model, tmp_meta = out_dir / ".model.tflite.tmp", out_dir / ".meta.json.tmp"
    tmp_model.write_bytes(model_bytes)
    tmp_meta.write_text(json.dumps(meta, indent=2, ensure_ascii=False))
    # O modelo primeiro e o meta.json por último: é a mudança do meta.json que dispara a recarga.
    os.replace(tmp_model, out_dir / "model.tflite")
    os.replace(tmp_meta, out_dir / "meta.json")
