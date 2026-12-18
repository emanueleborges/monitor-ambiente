#!/usr/bin/env bash
# Sobe a aplicação sozinha sempre que o Raspberry Pi ligar ou reiniciar.
#
# Uso (no Pi, dentro da pasta do projeto):
#   bash scripts/install-autostart.sh            instala/atualiza o serviço "envmon"
#   bash scripts/install-autostart.sh --remove   remove o serviço
#
# Quais partes opcionais sobem junto: COMPOSE_PROFILES no .env, por exemplo
#   COMPOSE_PROFILES=observability,assistant,retrain
# Comandos úteis: systemctl status envmon | sudo systemctl restart envmon | journalctl -u envmon
set -euo pipefail
cd "$(dirname "$0")/.." || exit 1
DIR="$PWD"
UNIT=/etc/systemd/system/envmon.service

if [ "${1:-}" = "--remove" ]; then
  sudo systemctl disable --now envmon.service 2>/dev/null || true
  sudo rm -f "$UNIT"
  sudo systemctl daemon-reload
  echo "Serviço envmon removido (os contêineres continuam com restart: unless-stopped)."
  exit 0
fi

DOCKER=$(command -v docker) || { echo "Docker não encontrado. Rode antes: bash scripts/setup-pi.sh" >&2; exit 1; }

echo "==> Docker e containerd ligando junto com o sistema"
sudo systemctl enable docker.service containerd.service

echo "==> Criando $UNIT (pasta $DIR, usuário $USER)"
sudo tee "$UNIT" >/dev/null <<EOF
[Unit]
Description=EnvMon AI (docker compose em $DIR)
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=$DIR
# lê o .env da pasta (inclusive COMPOSE_PROFILES) e sobe tudo; sem limite de tempo (1ª vez pode compilar imagem)
ExecStart=$DOCKER compose up -d
ExecStop=$DOCKER compose stop
TimeoutStartSec=0

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable envmon.service
sudo systemctl restart envmon.service
echo
systemctl --no-pager --lines=0 status envmon.service || true
echo
echo "Pronto: depois de reiniciar o Pi, a aplicação sobe sozinha."
grep -q '^COMPOSE_PROFILES=' .env 2>/dev/null \
  && echo "Partes opcionais que sobem junto: $(grep '^COMPOSE_PROFILES=' .env | cut -d= -f2)" \
  || echo "Dica: para subir Grafana/assistente/retreino junto, ponha no .env: COMPOSE_PROFILES=observability,assistant,retrain"
