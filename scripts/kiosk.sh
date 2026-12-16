#!/usr/bin/env bash
# Abre o painel em tela cheia (modo quiosque) toda vez que o Raspberry Pi iniciar.
# Funciona com o desktop padrão do Raspberry Pi OS (labwc). Para desfazer: bash scripts/kiosk.sh --remove
set -euo pipefail

AUTOSTART="$HOME/.config/labwc/autostart"
MARK="# envmon-kiosk"
BROWSER=$(command -v chromium || command -v chromium-browser || true)

if [ "${1:-}" = "--remove" ]; then
  [ -f "$AUTOSTART" ] && sed -i "/$MARK/d" "$AUTOSTART"
  echo "Quiosque removido do início automático."
  exit 0
fi

if [ -z "$BROWSER" ]; then
  echo "Chromium não encontrado. Instale com: sudo apt install chromium" >&2
  exit 1
fi

mkdir -p "$(dirname "$AUTOSTART")"
sed -i "/$MARK/d" "$AUTOSTART" 2>/dev/null || true
# Espera o painel responder antes de abrir (os containers podem demorar alguns segundos no boot).
echo "sh -c 'until curl -sf http://localhost/api/health >/dev/null; do sleep 2; done; $BROWSER --kiosk --noerrdialogs --disable-infobars --no-first-run --password-store=basic --app=http://localhost' & $MARK" >> "$AUTOSTART"
echo "Quiosque configurado em $AUTOSTART. Reinicie o Pi (sudo reboot) para ver o painel em tela cheia."
