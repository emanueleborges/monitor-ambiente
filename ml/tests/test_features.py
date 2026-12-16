import numpy as np

from envmon_ml import synthetic
from envmon_ml.features import HISTORY, WINDOW, BASELINE, Normalizer, build_windows, feature_size, feature_slices, history_to_vector


def test_tamanhos_e_fatias_cobrem_o_vetor_inteiro():
    assert HISTORY == WINDOW + BASELINE
    slices = feature_slices()
    assert sum(s.stop - s.start for s in slices.values()) == feature_size()
    assert list(slices) == ["temperature", "humidity", "pressure"]


def test_treino_e_inferencia_geram_o_mesmo_vetor():
    _, v = synthetic.generate(days=0.05, seed=3)
    norm = Normalizer.fit(v)
    batch = build_windows(v, norm)
    assert batch.shape == (len(v) - HISTORY + 1, feature_size())
    # o vetor que o serviço monta ao vivo tem que ser idêntico ao do treino
    for j in (0, 17, len(batch) - 1):
        np.testing.assert_allclose(history_to_vector(v[j : j + HISTORY], norm), batch[j], rtol=1e-5, atol=1e-5)


def test_normalizador_ida_e_volta():
    _, v = synthetic.generate(days=0.05, seed=4)
    n = Normalizer.fit(v)
    assert Normalizer.from_dict(n.to_dict()) == n


def test_serie_curta_demais_nao_quebra():
    _, v = synthetic.generate(days=0.05, seed=5)
    assert build_windows(v[: HISTORY - 1], Normalizer.fit(v)).shape == (0, feature_size())
