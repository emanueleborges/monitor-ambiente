import numpy as np

from envmon_ml import synthetic


def test_valores_plausiveis_e_sem_efeito_de_borda():
    _, v = synthetic.generate(days=1, seed=1)
    t, h, p = v.T
    assert 20 < t.min() and t.max() < 36
    assert 0 <= h.min() and h.max() <= 100
    assert 995 < p.min() and p.max() < 1025
    # a média das pontas não pode "despencar" (bug antigo de convolução com borda)
    edge, middle = t[:300].mean(), t[len(t) // 2 - 150 : len(t) // 2 + 150].mean()
    assert abs(edge - middle) < 6


def test_mesma_semente_mesma_serie():
    a = synthetic.generate(days=0.1, seed=9)[1]
    b = synthetic.generate(days=0.1, seed=9)[1]
    np.testing.assert_array_equal(a, b)


def test_anomalias_injetadas_alteram_so_o_trecho_do_evento():
    _, v = synthetic.generate(days=0.5, seed=2)
    dirty, events = synthetic.inject_anomalies(v, seed=3, count=8)
    assert len(events) == 8
    s, e, _ = events[0]
    assert not np.allclose(dirty[s:e], v[s:e])
    mask = np.ones(len(v), bool)
    for s, e, _ in events:
        mask[s:e] = False
    np.testing.assert_array_equal(dirty[mask], v[mask])
