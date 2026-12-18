// IA no próprio sensor (TinyML): o mesmo autoencoder int8 do Raspberry Pi, rodando no ESP32-C3.
// C++ puro, sem biblioteca e sem alocação dinâmica: compila no ESP32 e no PC (testes de paridade).
//
// Fluxo a cada leitura (5 s): guarda nas últimas EDGE_HISTORY leituras; com o histórico cheio,
// monta o vetor de 105 atributos (igual a ml/envmon_ml/features.py), passa pelo modelo int8 e
// compara o erro de reconstrução com o limiar. EDGE_CONSECUTIVE janelas seguidas = anomalia.
#pragma once
#include <math.h>
#include <stdint.h>
#include <string.h>

#include "edge_model.h"

struct EdgeResult {
  bool ready;          // histórico cheio (11 min depois de ligar)
  float error;         // erro de reconstrução (MSE)
  float score;         // erro / limiar (>= 1 = acima do limiar)
  bool anomaly;        // EDGE_CONSECUTIVE janelas seguidas acima do limiar
  uint8_t worst;       // grandeza que mais pesou: 0 temperatura, 1 umidade, 2 pressão
};

class EdgeDetector {
 public:
  EdgeDetector() { reset(); }

  void reset() {
    count_ = 0;
    head_ = 0;
    streak_ = 0;
  }

  EdgeResult push(float temperature, float humidity, float pressure) {
    float* slot = hist_[head_];
    slot[0] = temperature;
    slot[1] = humidity;
    slot[2] = pressure;
    head_ = (head_ + 1) % EDGE_HISTORY;
    if (count_ < EDGE_HISTORY) count_++;
    EdgeResult r = {false, 0.0f, 0.0f, false, 0};
    if (count_ < EDGE_HISTORY) return r;

    vectorize(x_);
    infer(x_, y_);
    float per[EDGE_N_FEATURES] = {0};
    const int per_len = EDGE_INPUT / EDGE_N_FEATURES;
    float total = 0;
    for (int i = 0; i < EDGE_INPUT; i++) {
      float d = x_[i] - y_[i];
      total += d * d;
      per[i / per_len] += d * d;
    }
    r.ready = true;
    r.error = total / EDGE_INPUT;
    r.score = r.error / EDGE_THRESHOLD;
    for (int f = 1; f < EDGE_N_FEATURES; f++)
      if (per[f] > per[r.worst]) r.worst = (uint8_t)f;
    streak_ = r.error > EDGE_THRESHOLD ? streak_ + 1 : 0;
    r.anomaly = streak_ >= EDGE_CONSECUTIVE;
    return r;
  }

  // Leitura i do histórico em ordem cronológica (0 = mais antiga)
  const float* at(int i) const { return hist_[(head_ + i) % EDGE_HISTORY]; }

  // Monta o vetor de entrada: por grandeza, [nível x12, variação x11, desvio x12]
  void vectorize(float* out) const {
    float base[EDGE_N_FEATURES] = {0};
    for (int i = 0; i < EDGE_BASELINE; i++)
      for (int f = 0; f < EDGE_N_FEATURES; f++) base[f] += at(i)[f];
    for (int f = 0; f < EDGE_N_FEATURES; f++) base[f] /= EDGE_BASELINE;

    int k = 0;
    for (int f = 0; f < EDGE_N_FEATURES; f++) {
      for (int i = 0; i < EDGE_WINDOW; i++)
        out[k++] = (at(EDGE_BASELINE + i)[f] - EDGE_LEVEL_MEAN[f]) / EDGE_LEVEL_STD[f];
      for (int i = 1; i < EDGE_WINDOW; i++)
        out[k++] = (at(EDGE_BASELINE + i)[f] - at(EDGE_BASELINE + i - 1)[f] - EDGE_DELTA_MEAN[f]) / EDGE_DELTA_STD[f];
      for (int i = 0; i < EDGE_WINDOW; i++)
        out[k++] = (at(EDGE_BASELINE + i)[f] - base[f] - EDGE_DEV_MEAN[f]) / EDGE_DEV_STD[f];
    }
  }

  // Autoencoder int8: quantiza a entrada, 4 camadas densas (como o FULLY_CONNECTED do TFLite) e dequantiza
  static void infer(const float* in, float* out) {
    int8_t a[EDGE_INPUT], b[EDGE_INPUT];
    for (int i = 0; i < EDGE_INPUT; i++) a[i] = clamp8(lroundf(in[i] / EDGE_IN_SCALE) + EDGE_IN_ZP);
    dense(a, b, EDGE_L0_W, EDGE_L0_B, EDGE_L0_M, EDGE_L0_IN, EDGE_L0_OUT, EDGE_L0_XZP, EDGE_L0_OZP, EDGE_L0_RELU);
    dense(b, a, EDGE_L1_W, EDGE_L1_B, EDGE_L1_M, EDGE_L1_IN, EDGE_L1_OUT, EDGE_L1_XZP, EDGE_L1_OZP, EDGE_L1_RELU);
    dense(a, b, EDGE_L2_W, EDGE_L2_B, EDGE_L2_M, EDGE_L2_IN, EDGE_L2_OUT, EDGE_L2_XZP, EDGE_L2_OZP, EDGE_L2_RELU);
    dense(b, a, EDGE_L3_W, EDGE_L3_B, EDGE_L3_M, EDGE_L3_IN, EDGE_L3_OUT, EDGE_L3_XZP, EDGE_L3_OZP, EDGE_L3_RELU);
    for (int i = 0; i < EDGE_INPUT; i++) out[i] = (a[i] - EDGE_OUT_ZP) * EDGE_OUT_SCALE;
  }

 private:
  static int8_t clamp8(long v) { return (int8_t)(v < -128 ? -128 : v > 127 ? 127 : v); }

  static void dense(const int8_t* x, int8_t* y, const int8_t* w, const int32_t* bias, const float* mult,
                    int n_in, int n_out, int32_t xzp, int32_t ozp, int32_t relu) {
    for (int o = 0; o < n_out; o++) {
      int32_t acc = bias[o];
      const int8_t* row = w + o * n_in;
      for (int i = 0; i < n_in; i++) acc += (int32_t)(x[i] - xzp) * row[i];
      long q = lroundf(acc * mult[o]) + ozp;
      if (relu && q < ozp) q = ozp;  // ReLU no domínio quantizado
      y[o] = clamp8(q);
    }
  }

  float hist_[EDGE_HISTORY][EDGE_N_FEATURES];
  int count_, head_, streak_;
  float x_[EDGE_INPUT], y_[EDGE_INPUT];
};
