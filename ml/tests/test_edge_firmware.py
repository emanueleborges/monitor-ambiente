"""TinyML no ESP32-C3: o runtime C++ do firmware precisa dar o mesmo resultado que o LiteRT do Pi."""
import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from envmon_ml import synthetic
from envmon_ml.features import HISTORY, Normalizer, history_to_vector

ROOT = Path(__file__).resolve().parents[2]
MODELS = ROOT / "ml" / "models"
INCLUDE = ROOT / "firmware" / "include"

pytestmark = pytest.mark.skipif(shutil.which("g++") is None, reason="precisa do g++")


@pytest.fixture(scope="module")
def harness(tmp_path_factory):
    exe = tmp_path_factory.mktemp("edge") / "edge"
    subprocess.run(["g++", "-std=gnu++17", "-O2", "-Wall", "-Wextra", "-Werror", f"-I{INCLUDE}",
                    str(Path(__file__).with_name("edge_harness.cpp")), "-o", str(exe)], check=True)
    return exe


def run_cpp(exe, values):
    out = subprocess.run([str(exe)], input="\n".join(f"{t:.4f} {h:.4f} {p:.4f}" for t, h, p in values),
                         capture_output=True, text=True, check=True).stdout.split("\n")
    return [None if line == "-" else tuple(float(x) for x in line.split()) for line in out if line]


def litert_errors(values):
    from ai_edge_litert.interpreter import Interpreter
    meta = json.loads((MODELS / "meta.json").read_text())
    norm = Normalizer.from_dict(meta["normalizer"])
    it = Interpreter(model_path=str(MODELS / "model.tflite"))
    it.allocate_tensors()
    i_in, i_out = it.get_input_details()[0]["index"], it.get_output_details()[0]["index"]
    errs = []
    for end in range(HISTORY, len(values) + 1):
        x = history_to_vector(values[end - HISTORY:end], norm)[None, :]
        it.set_tensor(i_in, x)
        it.invoke()
        errs.append(float(((x - it.get_tensor(i_out)) ** 2).mean()))
    return np.array(errs), meta["threshold"]


def test_cabecalho_do_firmware_corresponde_ao_modelo_atual(tmp_path):
    """Se o modelo for retreinado, o edge_model.h precisa ser exportado de novo (python export_firmware.py)."""
    out = tmp_path / "edge_model.h"
    subprocess.run(["python", str(ROOT / "ml" / "export_firmware.py"), "--out", str(out)], check=True, cwd=ROOT / "ml",
                   capture_output=True)
    assert out.read_text() == (INCLUDE / "edge_model.h").read_text()


def test_paridade_com_o_litert_em_dados_normais_e_anomalias(harness):
    _, clean = synthetic.generate(days=0.25, interval_s=5, seed=21)
    values, _events = synthetic.inject_anomalies(clean, seed=21, count=8)
    values = np.asarray(values, dtype=np.float64)
    cpp = run_cpp(harness, values)
    assert cpp[: HISTORY - 1] == [None] * (HISTORY - 1)  # 11 min de histórico antes da 1ª inferência
    cpp_err = np.array([r[0] for r in cpp[HISTORY - 1:]])
    ref, thr = litert_errors(values)
    assert len(cpp_err) == len(ref)
    rel = np.abs(cpp_err - ref) / np.maximum(ref, 1e-3)
    assert np.median(rel) < 0.01          # mesma conta, mesmos int8: diferença típica < 1 %
    agree = np.mean((cpp_err > thr) == (ref > thr))
    assert agree > 0.995                  # decisão acima/abaixo do limiar praticamente idêntica
    assert (ref > thr).sum() > 0          # o trecho tem anomalias de verdade
