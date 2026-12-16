#!/usr/bin/env bash
# Instala e sobe o env-monitor-ai no Raspberry Pi 5 (Raspberry Pi OS 64-bit).
# Uso (dentro da pasta do projeto, no Pi):  bash scripts/setup-pi.sh
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "$(uname -m)" != "aarch64" ]; then
  echo "Aviso: este sistema não é 64-bit (uname -m = $(uname -m)). Use o Raspberry Pi OS (64-bit)." >&2
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "==> Instalando Docker (script oficial get.docker.com)"
  curl -fsSL https://get.docker.com | sh
  sudo usermod -aG docker "$USER"
  echo "==> Docker instalado. Saia e entre de novo na sessão (ou reinicie) e rode este script outra vez."
  exit 0
fi

if [ ! -f .env ]; then
  cp .env.example .env
  echo "==> Criei o arquivo .env. Troque a senha do Grafana nele (GRAFANA_PASSWORD)."
fi

echo "==> Baixando as imagens prontas do GitHub (GHCR)"
if docker compose pull --ignore-pull-failures --quiet; then
  echo "    ok (o que não foi baixado será compilado aqui)"
fi
echo "==> Subindo os serviços"
if [ "${BUILD_LOCAL:-0}" = "1" ]; then
  docker compose up -d --build      # BUILD_LOCAL=1: compila tudo no Pi
else
  docker compose up -d              # usa as imagens baixadas; compila só as que faltarem
fi

IP=$(hostname -I | awk '{print $1}')
echo
echo "Pronto!"
echo "  Painel:        http://$IP   (ou http://$(hostname).local)"
echo "  API:           http://$IP/api/health"
echo "  Broker MQTT:   $IP:1883   <- use este IP no firmware (include/config.h)"
echo
echo "Sem o ESP32 ainda? Rode o simulador:  docker compose --profile demo up -d simulator"
echo "Observabilidade (Prometheus+Grafana):  docker compose --profile observability up -d"
echo "                                       Grafana em http://$IP:3001 (usuário admin; senha em .env)"
echo "Painel em tela cheia na tela de 7\":    bash scripts/kiosk.sh"
echo "Assistente com IA local (Pi de 8 GB):  bash scripts/setup-assistant.sh"
