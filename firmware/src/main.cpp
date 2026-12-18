// Nó sensor de ambiente: ESP32-C3 + BME280 -> MQTT
//
// Tópicos publicados:
//   envmon/<DEVICE_ID>/telemetry  {"deviceId","boot","seq","temperature","humidity","pressure","rssi","uptimeMs",
//                                  "edgeScore","edgeAnomaly","edgeWorst","sig"}
//   edge*: resultado da IA rodando no próprio ESP32 (TinyML), depois de 11 min de histórico
//   envmon/<DEVICE_ID>/status     "online" | "offline" (retido; "offline" via Last Will)
//
// Assinatura (quando DEVICE_KEY está definida em config.h):
//   sig = HMAC-SHA256(chave do sensor, JSON exato sem o campo "sig"), em hexadecimal.
//   O JSON assinado é o próprio payload até antes de ,"sig":... mais a chave de fechamento.
//   "boot" (contador gravado na flash, sobe a cada religada) + "seq" impedem repetir mensagens antigas.

#include <Arduino.h>
#include <WiFi.h>
#include <Wire.h>
#include <Adafruit_BME280.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include "hmac_sha256.h"
#include "edge_detector.h"   // IA no próprio sensor (mesmo modelo int8 do Pi)

#if __has_include("config.h")
#include "config.h"
#else
#error "Crie include/config.h a partir de include/config.example.h"
#endif

#ifndef DEVICE_KEY
#define DEVICE_KEY ""   // sem chave = mensagens sem assinatura (só funciona com SIGNATURE_MODE off/monitor)
#endif

static Adafruit_BME280 bme;
static EdgeDetector edge;  // ~4 KB de RAM; pesos (7 KB) ficam na flash
static WiFiClient net;
static PubSubClient mqtt(net);

static char topicTelemetry[64];
static char topicStatus[64];
static uint32_t seq = 0;
static uint32_t bootCount = 0;
static uint8_t deviceKey[32];
static size_t deviceKeyLen = 0;

// Converte a chave de 64 caracteres hexadecimais (gerada por setup-mqtt-security.sh) em 32 bytes.
static size_t parseHexKey(const char* hex, uint8_t* out, size_t max) {
  size_t len = strlen(hex);
  if (len == 0 || len % 2 != 0 || len / 2 > max) return 0;
  for (size_t i = 0; i < len / 2; i++) {
    char byte[3] = {hex[2 * i], hex[2 * i + 1], 0};
    char* end = nullptr;
    long v = strtol(byte, &end, 16);
    if (*end != 0) return 0;
    out[i] = (uint8_t)v;
  }
  return len / 2;
}

// Contador de religadas guardado na flash (NVS). Junto com "seq", forma um número que só cresce.
static uint32_t nextBootCount() {
  Preferences prefs;
  prefs.begin("envmon", false);
  uint32_t n = prefs.getUInt("boot", 0) + 1;
  prefs.putUInt("boot", n);
  prefs.end();
  return n;
}

static bool hmacHex(const char* data, size_t len, char* outHex /* 65 bytes */) {
  uint8_t mac[32];
  envmon_hmac_sha256(deviceKey, deviceKeyLen, (const uint8_t*)data, len, mac);
  for (int i = 0; i < 32; i++) sprintf(outHex + 2 * i, "%02x", mac[i]);
  outHex[64] = 0;
  return true;
}
static uint32_t lastPublish = 0;
static bool sensorOk = false;

static bool beginSensor() {
  Wire.begin(I2C_SDA, I2C_SCL);
  // Módulos BME280 vêm com endereço 0x76 ou 0x77, dependendo do fabricante.
  for (uint8_t addr : {0x76, 0x77}) {
    if (bme.begin(addr, &Wire)) {
      Serial.printf("[bme280] encontrado em 0x%02X\n", addr);
      // Modo "weather monitoring" do datasheet: baixo ruído e baixo consumo.
      bme.setSampling(Adafruit_BME280::MODE_FORCED,
                      Adafruit_BME280::SAMPLING_X1,
                      Adafruit_BME280::SAMPLING_X1,
                      Adafruit_BME280::SAMPLING_X1,
                      Adafruit_BME280::FILTER_OFF);
      return true;
    }
  }
  Serial.println("[bme280] nao encontrado. Confira SDA/SCL, 3V3 e GND.");
  return false;
}

static void connectWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  Serial.printf("[wifi] conectando em %s", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 20000) {
    delay(500);
    Serial.print('.');
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("\n[wifi] ok, IP %s\n", WiFi.localIP().toString().c_str());
  } else {
    Serial.println("\n[wifi] falhou, tentando de novo depois");
  }
}

static void connectMqtt() {
  if (mqtt.connected() || WiFi.status() != WL_CONNECTED) return;
  String clientId = String("envmon-") + DEVICE_ID + "-" + String((uint32_t)ESP.getEfuseMac(), HEX);
  Serial.printf("[mqtt] conectando em %s:%d\n", MQTT_HOST, MQTT_PORT);
  const char* user = strlen(MQTT_USER) ? MQTT_USER : nullptr;
  const char* pass = strlen(MQTT_PASSWORD) ? MQTT_PASSWORD : nullptr;
  // Last Will: se o nó cair, o broker publica "offline" no lugar dele.
  if (mqtt.connect(clientId.c_str(), user, pass, topicStatus, 1, true, "offline")) {
    mqtt.publish(topicStatus, "online", true);
    Serial.println("[mqtt] conectado");
  } else {
    Serial.printf("[mqtt] falhou, rc=%d\n", mqtt.state());
  }
}

static void publishReading() {
  if (!sensorOk) {
    sensorOk = beginSensor();
    if (!sensorOk) return;
  }
  if (!bme.takeForcedMeasurement()) {
    Serial.println("[bme280] leitura falhou");
    sensorOk = false;
    return;
  }

  float t = bme.readTemperature();        // °C
  float h = bme.readHumidity();           // %
  float p = bme.readPressure() / 100.0f;  // hPa
  if (isnan(t) || isnan(h) || isnan(p)) {
    Serial.println("[bme280] valores invalidos");
    return;
  }

  // TinyML: o autoencoder roda aqui mesmo, em ~1 ms, antes de a leitura sair do sensor
  static const char* const NAMES[] = {"temperature", "humidity", "pressure"};
  EdgeResult er = edge.push(t, h, p);
  if (er.anomaly) Serial.printf("[ia] anomalia no sensor (%.2fx o limiar, %s)\n", er.score, NAMES[er.worst]);

  JsonDocument doc;
  doc["deviceId"] = DEVICE_ID;
  doc["boot"] = bootCount;
  doc["seq"] = seq++;
  doc["temperature"] = roundf(t * 100) / 100;
  doc["humidity"] = roundf(h * 100) / 100;
  doc["pressure"] = roundf(p * 100) / 100;
  doc["rssi"] = WiFi.RSSI();
  doc["uptimeMs"] = millis();
  if (er.ready) {
    doc["edgeScore"] = roundf(er.score * 1000) / 1000;
    doc["edgeAnomaly"] = er.anomaly;
    if (er.anomaly) doc["edgeWorst"] = NAMES[er.worst];
  }

  char payload[352];
  size_t n = serializeJson(doc, payload, sizeof(payload) - 80);
  if (n == 0 || payload[n - 1] != '}') {
    Serial.println("[pub] JSON grande demais");
    return;
  }
  if (deviceKeyLen > 0) {
    // Assina exatamente estes bytes e acrescenta ,"sig":"..." antes da chave final.
    char sig[65];
    if (!hmacHex(payload, n, sig)) {
      Serial.println("[sig] falha no HMAC");
      return;
    }
    n = n - 1 + snprintf(payload + n - 1, sizeof(payload) - n + 1, ",\"sig\":\"%s\"}", sig);
  }
  bool ok = mqtt.publish(topicTelemetry, (const uint8_t*)payload, n, false);
  Serial.printf("[pub] %s %s\n", ok ? "ok" : "FALHOU", payload);
}

void setup() {
  Serial.begin(115200);
  delay(1500);  // tempo para o USB CDC enumerar
  Serial.println("\n== env-monitor-ai | no sensor ESP32-C3 ==");

  snprintf(topicTelemetry, sizeof(topicTelemetry), "envmon/%s/telemetry", DEVICE_ID);
  snprintf(topicStatus, sizeof(topicStatus), "envmon/%s/status", DEVICE_ID);

  bootCount = nextBootCount();
  deviceKeyLen = parseHexKey(DEVICE_KEY, deviceKey, sizeof(deviceKey));
  if (deviceKeyLen > 0) {
    Serial.printf("[sig] mensagens assinadas (HMAC-SHA256), boot #%lu\n", (unsigned long)bootCount);
  } else if (strlen(DEVICE_KEY) > 0) {
    Serial.println("[sig] DEVICE_KEY invalida (esperado: 64 caracteres hexadecimais). Enviando SEM assinatura.");
  } else {
    Serial.println("[sig] sem DEVICE_KEY: mensagens sem assinatura");
  }

  Serial.printf("[ia] modelo %s no sensor; primeira analise em 11 min\n", EDGE_MODEL_VERSION);

  sensorOk = beginSensor();
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(512);  // tópico + JSON com a IA do sensor + assinatura
  mqtt.setKeepAlive(30);
  connectWifi();
}

void loop() {
  static uint32_t lastReconnect = 0;
  if ((WiFi.status() != WL_CONNECTED || !mqtt.connected()) && millis() - lastReconnect > 5000) {
    lastReconnect = millis();
    connectWifi();
    connectMqtt();
  }
  mqtt.loop();

  if (mqtt.connected() && millis() - lastPublish >= PUBLISH_INTERVAL_MS) {
    lastPublish = millis();
    publishReading();
  }
  delay(10);
}
