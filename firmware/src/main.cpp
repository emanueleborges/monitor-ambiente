// Nó sensor de ambiente: ESP32-C3 + BME280 -> MQTT
//
// Tópicos publicados:
//   envmon/<DEVICE_ID>/telemetry  {"deviceId","seq","temperature","humidity","pressure","rssi","uptimeMs"}
//   envmon/<DEVICE_ID>/status     "online" | "offline" (retido; "offline" via Last Will)

#include <Arduino.h>
#include <WiFi.h>
#include <Wire.h>
#include <Adafruit_BME280.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>

#if __has_include("config.h")
#include "config.h"
#else
#error "Crie include/config.h a partir de include/config.example.h"
#endif

static Adafruit_BME280 bme;
static WiFiClient net;
static PubSubClient mqtt(net);

static char topicTelemetry[64];
static char topicStatus[64];
static uint32_t seq = 0;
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

  JsonDocument doc;
  doc["deviceId"] = DEVICE_ID;
  doc["seq"] = seq++;
  doc["temperature"] = roundf(t * 100) / 100;
  doc["humidity"] = roundf(h * 100) / 100;
  doc["pressure"] = roundf(p * 100) / 100;
  doc["rssi"] = WiFi.RSSI();
  doc["uptimeMs"] = millis();

  char payload[192];
  size_t n = serializeJson(doc, payload, sizeof(payload));
  bool ok = mqtt.publish(topicTelemetry, (const uint8_t*)payload, n, false);
  Serial.printf("[pub] %s %s\n", ok ? "ok" : "FALHOU", payload);
}

void setup() {
  Serial.begin(115200);
  delay(1500);  // tempo para o USB CDC enumerar
  Serial.println("\n== env-monitor-ai | no sensor ESP32-C3 ==");

  snprintf(topicTelemetry, sizeof(topicTelemetry), "envmon/%s/telemetry", DEVICE_ID);
  snprintf(topicStatus, sizeof(topicStatus), "envmon/%s/status", DEVICE_ID);

  sensorOk = beginSensor();
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(256);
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
