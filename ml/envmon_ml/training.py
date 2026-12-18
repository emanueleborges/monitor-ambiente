"""Treino do autoencoder e exportação para LiteRT int8 (precisa de TensorFlow)."""
from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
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


_SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


def allowed_model_roots() -> list[Path]:
    """Pastas onde é permitido gravar modelos. Padrão: ml/models do repositório, MODEL_DIR (/models no Pi)
    e a pasta temporária do sistema. Acrescente outras em ENVMON_MODEL_ROOTS (separadas por ':')."""
    roots = [Path(__file__).resolve().parents[1] / "models", Path(os.getenv("MODEL_DIR", "/models")),
             Path(tempfile.gettempdir())]
    roots += [Path(p) for p in os.getenv("ENVMON_MODEL_ROOTS", "").split(":") if p]
    return [r.resolve() for r in roots]


def safe_output_dir(out_dir: Path) -> Path:
    """Resolve o caminho (inclusive links simbólicos) e recusa qualquer lugar fora das pastas permitidas."""
    target = Path(out_dir).resolve()
    if not any(target == root or target.is_relative_to(root) for root in allowed_model_roots()):
        raise ValueError(f"pasta de modelos não permitida: {target} (permitidas: ENVMON_MODEL_ROOTS)")
    return target


def safe_version(value: object) -> str:
    """A versão vem de um arquivo (meta.json) e vira nome de pasta: só letras, números, '.', '_' e '-'."""
    text = str(value or "")
    return text if _SAFE_NAME.match(text) and ".." not in text else time.strftime("anterior-%Y%m%d-%H%M%S")


def save_model(out_dir: Path, model_bytes: bytes, meta: dict, keep_history: int = 4) -> None:
    """Grava de forma atômica: o serviço de inferência nunca lê um modelo pela metade.
    O modelo anterior vai para out_dir/history/<versão>/ (mantém os últimos `keep_history`)."""
    out_dir = safe_output_dir(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    old_meta = out_dir / "meta.json"
    if keep_history > 0 and old_meta.exists() and (out_dir / "model.tflite").exists():
        try:
            old_version = json.loads(old_meta.read_text()).get("version")
        except (ValueError, AttributeError):
            old_version = None
        history_root = (out_dir / "history").resolve()
        hist = (history_root / safe_version(old_version)).resolve()
        if not hist.is_relative_to(history_root):  # defesa extra, mesmo com o nome já validado
            raise ValueError(f"caminho de histórico inválido: {hist}")
        hist.mkdir(parents=True, exist_ok=True)
        shutil.copy2(out_dir / "model.tflite", hist / "model.tflite")
        shutil.copy2(old_meta, hist / "meta.json")
        versions = sorted(p for p in history_root.iterdir() if p.is_dir() and not p.is_symlink())
        for p in versions[:-keep_history]:
            if p.resolve().is_relative_to(history_root):
                shutil.rmtree(p, ignore_errors=True)

    tmp_model, tmp_meta = out_dir / ".model.tflite.tmp", out_dir / ".meta.json.tmp"
    tmp_model.write_bytes(model_bytes)
    tmp_meta.write_text(json.dumps(meta, indent=2, ensure_ascii=False))
    # O modelo primeiro e o meta.json por último: é a mudança do meta.json que dispara a recarga.
    os.replace(tmp_model, out_dir / "model.tflite")
    os.replace(tmp_meta, out_dir / "meta.json")
