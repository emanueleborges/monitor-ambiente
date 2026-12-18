#pragma once
// Copie este arquivo para config.h e preencha com os seus dados.
// config.h está no .gitignore para não publicar senhas no GitHub.

// Wi-Fi (o ESP32-C3 só funciona em 2.4 GHz)
#define WIFI_SSID "sua-rede"
#define WIFI_PASSWORD "sua-senha"

// Broker MQTT (o IP do Raspberry Pi 5 na sua rede)
#define MQTT_HOST "192.168.1.9"
#define MQTT_PORT 1883
#define MQTT_USER ""      // modo seguro: igual ao DEVICE_ID (scripts/setup-mqtt-security.sh imprime estas linhas)
#define MQTT_PASSWORD ""

// Identificação do nó (use um id por sensor: sala, quarto, laboratorio...)
#define DEVICE_ID "sala"

// Chave da assinatura HMAC-SHA256 deste sensor (64 caracteres hexadecimais).
// Gerada por scripts/setup-mqtt-security.sh. Vazia = mensagens sem assinatura.
#define DEVICE_KEY ""

// Intervalo entre leituras. O modelo de IA foi treinado com 5 s;
// se mudar aqui, retreine o modelo com dados no novo intervalo.
#define PUBLISH_INTERVAL_MS 5000

// Pinos I2C. No ESP32-C3 Super Mini: SDA = GPIO8, SCL = GPIO9.
#define I2C_SDA 8
#define I2C_SCL 9
