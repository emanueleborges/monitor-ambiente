"""Segurança do save_model: nada é gravado fora das pastas de modelos (sem TensorFlow)."""
import json

import pytest

from envmon_ml import training


def write_model(d, version):
    d.mkdir(parents=True, exist_ok=True)
    (d / "model.tflite").write_bytes(b"old")
    (d / "meta.json").write_text(json.dumps({"version": version}))


def test_recusa_pasta_fora_das_permitidas(monkeypatch, tmp_path):
    monkeypatch.setenv("ENVMON_MODEL_ROOTS", "")
    monkeypatch.setattr(training.tempfile, "gettempdir", lambda: str(tmp_path / "tmp-permitido"))
    with pytest.raises(ValueError, match="não permitida"):
        training.save_model(tmp_path / "qualquer-lugar", b"x", {"version": "v1"})


@pytest.mark.parametrize("evil", ["../../fora", "../history2", "/etc/passwd", "a/../../b", ".oculto", "", None, 123])
def test_versao_adulterada_no_meta_nao_escapa_do_historico(tmp_path, evil):
    out = tmp_path / "models"
    write_model(out, evil)
    training.save_model(out, b"new", {"version": "novo"}, keep_history=4)
    hist = list((out / "history").iterdir())
    assert len(hist) == 1 and hist[0].parent == out / "history"
    assert not (tmp_path / "fora").exists() and not (out / "history2").exists()
    assert (out / "model.tflite").read_bytes() == b"new"


def test_versao_normal_vira_pasta_do_historico_e_mantem_so_as_ultimas(tmp_path):
    out = tmp_path / "models"
    for i in range(6):
        write_model(out, f"2026120{i}-030000") if i == 0 else None
        training.save_model(out, f"m{i}".encode(), {"version": f"2026120{i + 1}-030000"}, keep_history=4)
    names = sorted(p.name for p in (out / "history").iterdir())
    assert len(names) == 4 and names[-1] == "20261205-030000"
