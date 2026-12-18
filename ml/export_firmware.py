"""Exporta o modelo do Pi (LiteRT int8) para o firmware do ESP32-C3 (TinyML no sensor).

Gera firmware/include/edge_model.h com os pesos int8, as escalas de quantização, a normalização
e o limiar, tudo como constantes C (vão para a flash do ESP32, ~8 KB). O runtime em
firmware/include/edge_detector.h faz as mesmas contas do TFLite, sem nenhuma biblioteca.

    python export_firmware.py                       # usa ml/models/model.tflite + meta.json
    python export_firmware.py --model-dir /models   # modelo retreinado (dentro do contêiner)
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from envmon_ml.features import BASELINE, FEATURES, HISTORY, WINDOW, feature_size

HERE = Path(__file__).resolve().parent
DEFAULT_OUT = HERE.parent / "firmware" / "include" / "edge_model.h"


def load_layers(model_path: Path) -> dict:
    """Lê do .tflite: quantização da entrada, as 4 camadas densas e a quantização da saída."""
    from ai_edge_litert.interpreter import Interpreter

    it = Interpreter(model_path=str(model_path))
    it.allocate_tensors()
    tensors = {t["index"]: t for t in it.get_tensor_details()}
    ops = [o for o in it._get_ops_details() if o["op_name"] in ("QUANTIZE", "FULLY_CONNECTED", "DEQUANTIZE")]
    if [o["op_name"] for o in ops] != ["QUANTIZE"] + ["FULLY_CONNECTED"] * 4 + ["DEQUANTIZE"]:
        raise SystemExit(f"arquitetura inesperada: {[o['op_name'] for o in ops]}")

    def qp(idx):
        q = tensors[idx]["quantization_parameters"]
        return [float(x) for x in q["scales"]], [int(x) for x in q["zero_points"]]

    in_scale, in_zp = qp(ops[0]["outputs"][0])
    layers = []
    for o in ops[1:5]:
        x_idx, w_idx, b_idx = o["inputs"]
        out_idx = o["outputs"][0]
        w = it.get_tensor(w_idx).astype(np.int8)  # [saídas, entradas]
        b = it.get_tensor(b_idx).astype(np.int32)
        w_scale, _ = qp(w_idx)
        x_scale, x_zp = qp(x_idx)
        o_scale, o_zp = qp(out_idx)
        layers.append({"w": w, "b": b, "w_scale": w_scale, "x_scale": x_scale[0], "x_zp": x_zp[0],
                       "o_scale": o_scale[0], "o_zp": o_zp[0], "relu": "Relu" in tensors[out_idx]["name"]})
    out_scale, out_zp = qp(ops[5]["inputs"][0])
    return {"in_scale": in_scale[0], "in_zp": in_zp[0], "layers": layers, "out_scale": out_scale[0], "out_zp": out_zp[0]}


def c_array(ctype: str, name: str, values, per_line: int = 16) -> str:
    vals = list(values)
    fmt = (lambda v: f"{v:.9g}f") if ctype == "float" else str
    lines = [", ".join(fmt(v) for v in vals[i:i + per_line]) for i in range(0, len(vals), per_line)]
    return f"static const {ctype} {name}[{len(vals)}] = {{\n  " + ",\n  ".join(lines) + "\n};\n"


def render(model: dict, meta: dict) -> str:
    n = meta["normalizer"]
    out = [
        "// GERADO por ml/export_firmware.py — não edite à mão. Modelo:",
        f"//   versão {meta.get('version', '?')}, origem {meta.get('source', '?')}, limiar {meta['threshold']:.6f}",
        "#pragma once",
        "#include <stdint.h>",
        "",
        f"#define EDGE_N_FEATURES {len(FEATURES)}",
        f"#define EDGE_WINDOW {WINDOW}",
        f"#define EDGE_BASELINE {BASELINE}",
        f"#define EDGE_HISTORY {HISTORY}",
        f"#define EDGE_INPUT {feature_size()}",
        f"#define EDGE_CONSECUTIVE {int(meta.get('consecutive', 2))}",
        f"static const float EDGE_THRESHOLD = {meta['threshold']:.9g}f;",
        f'static const char EDGE_MODEL_VERSION[] = "{meta.get("version", "?")}";',
        "",
        "// Normalização (mesma do treino): nível, variação e desvio da referência, por grandeza",
    ]
    for key in ("level_mean", "level_std", "delta_mean", "delta_std", "dev_mean", "dev_std"):
        out.append(c_array("float", f"EDGE_{key.upper()}", n[key]))
    out += [f"static const float EDGE_IN_SCALE = {model['in_scale']:.9g}f;",
            f"static const int32_t EDGE_IN_ZP = {model['in_zp']};",
            f"static const float EDGE_OUT_SCALE = {model['out_scale']:.9g}f;",
            f"static const int32_t EDGE_OUT_ZP = {model['out_zp']};", ""]
    for i, L in enumerate(model["layers"]):
        o, k = L["w"].shape
        out.append(f"// camada {i}: {k} -> {o}{' + ReLU' if L['relu'] else ''}")
        out.append(f"#define EDGE_L{i}_IN {k}\n#define EDGE_L{i}_OUT {o}")
        out.append(c_array("int8_t", f"EDGE_L{i}_W", L["w"].reshape(-1)))
        out.append(c_array("int32_t", f"EDGE_L{i}_B", L["b"], 8))
        # multiplicador real por canal: escala_entrada * escala_peso / escala_saída
        out.append(c_array("float", f"EDGE_L{i}_M", [L["x_scale"] * ws / L["o_scale"] for ws in L["w_scale"]], 8))
        out.append(f"static const int32_t EDGE_L{i}_XZP = {L['x_zp']};\n"
                   f"static const int32_t EDGE_L{i}_OZP = {L['o_zp']};\n"
                   f"static const int32_t EDGE_L{i}_RELU = {1 if L['relu'] else 0};\n")
    return "\n".join(out)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model-dir", type=Path, default=HERE / "models")
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    a = ap.parse_args()
    meta = json.loads((a.model_dir / "meta.json").read_text())
    model = load_layers(a.model_dir / "model.tflite")
    text = render(model, meta)
    a.out.write_text(text)
    weights = sum(L["w"].size for L in model["layers"])
    print(f"{a.out}: {weights} pesos int8 ({weights / 1024:.1f} KB), modelo {meta.get('version')}, limiar {meta['threshold']:.4f}")


if __name__ == "__main__":
    main()
