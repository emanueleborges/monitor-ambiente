#!/usr/bin/env bash
# Liga as notificações do EnvMon AI no Telegram.
# Uso (no Pi, dentro da pasta do projeto):  bash scripts/setup-telegram.sh
set -euo pipefail
cd "$(dirname "$0")/.."
API=${TELEGRAM_API_URL:-https://api.telegram.org}

[ -f .env ] || cp .env.example .env

set_env() {  # set_env CHAVE VALOR: troca ou acrescenta a linha no .env
  if grep -q "^$1=" .env; then
    python3 - "$1" "$2" <<'PY'
import sys, re
k, v = sys.argv[1], sys.argv[2]
s = open(".env").read()
s = re.sub(rf"^{re.escape(k)}=.*$", lambda m: f"{k}={v}", s, flags=re.M)
open(".env", "w").write(s)
PY
  else
    echo "$1=$2" >> .env
  fi
}

cat <<'TXT'
== 1. Crie o bot ==
  No Telegram, abra uma conversa com @BotFather e mande:  /newbot
  Escolha um nome (ex.: EnvMon da Casa) e um usuário terminado em "bot" (ex.: envmon_casa_bot).
  O BotFather responde com um token parecido com  123456789:AAH...xyz

  Para colar no terminal: Cmd+V (Mac, via SSH) ou Ctrl+Shift+V (terminal do próprio Pi).
TXT
read -r -p "Cole o token do bot e aperte Enter: " TOKEN
TOKEN=$(echo "$TOKEN" | tr -d '[:space:]')
[[ "$TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]{30,}$ ]] || { echo "Isso não parece um token do BotFather (formato 123456789:AA...)." >&2; exit 1; }

ME=$(curl -fsS "$API/bot$TOKEN/getMe" || true)
BOT=$(echo "$ME" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["result"]["username"] if d.get("ok") else "")' 2>/dev/null || true)
[ -n "$BOT" ] || { echo "O Telegram recusou esse token. Confira se copiou inteiro." >&2; exit 1; }
echo "Bot encontrado: @$BOT"

cat <<TXT

== 2. Conecte a sua conversa ==
  No Telegram, abra  https://t.me/$BOT  e mande qualquer mensagem (ex.: oi).
  Quer receber num grupo? Adicione o bot ao grupo e mande uma mensagem lá.
TXT
read -r -p "Depois de mandar a mensagem, aperte Enter... " _

CHAT=""
for _ in 1 2 3 4 5; do
  UPD=$(curl -fsS "$API/bot$TOKEN/getUpdates?timeout=5" || true)
  CHAT=$(echo "$UPD" | python3 -c '
import json, sys
d = json.load(sys.stdin)
chats = [u["message"]["chat"] for u in d.get("result", []) if "message" in u]
if chats:
    c = chats[-1]
    name = c.get("title") or c.get("first_name") or ""
    print(str(c["id"]) + "\t" + name)
' 2>/dev/null || true)
  [ -n "$CHAT" ] && break
  echo "Ainda não chegou nenhuma mensagem; tentando de novo..."
  sleep 3
done
[ -n "$CHAT" ] || { echo "Não encontrei a mensagem. Mande um 'oi' para @$BOT e rode o script de novo." >&2; exit 1; }
CHAT_ID=$(echo "$CHAT" | cut -f1); CHAT_NAME=$(echo "$CHAT" | cut -f2)
echo "Conversa encontrada: $CHAT_NAME (id $CHAT_ID)"

# Limpa a fila de mensagens já lidas, para o backend não responder ao "oi" do teste.
LAST=$(echo "$UPD" | python3 -c 'import json,sys; r=json.load(sys.stdin).get("result",[]); print(r[-1]["update_id"]+1 if r else 0)')
curl -fsS "$API/bot$TOKEN/getUpdates?offset=$LAST&timeout=0" >/dev/null || true

set_env TELEGRAM_BOT_TOKEN "$TOKEN"
set_env TELEGRAM_CHAT_ID "$CHAT_ID"
# Revisado (hotspot do Sonar "clear-text protocol"): é só um link para o painel na rede local, que não tem TLS
# por padrão e não recebe credenciais. Para acesso de fora de casa, use VPN ou um proxy HTTPS (README > Segurança).
grep -q '^DASHBOARD_URL=.\+' .env || set_env DASHBOARD_URL "http://$(hostname).local"  # NOSONAR
chmod 600 .env
echo "Gravado no .env (que não vai para o GitHub)."

curl -fsS -X POST "$API/bot$TOKEN/sendMessage" -H 'Content-Type: application/json' \
  -d "{\"chat_id\": \"$CHAT_ID\", \"parse_mode\": \"HTML\", \"text\": \"✅ <b>EnvMon AI conectado!</b>\nVocê vai receber aqui os incidentes do ambiente e os alertas do sistema.\nMande /ajuda para ver os comandos.\"}" >/dev/null \
  && echo "Mensagem de teste enviada para o Telegram."

echo
echo "== 3. Aplicando =="
docker compose up -d --force-recreate backend
if grep -qx prometheus <<< "$(docker compose ps --services --status running)"; then
  docker compose --profile observability up -d alertmanager prometheus
fi
echo
echo "Pronto! Teste no Telegram:  /status   /incidentes   /pergunte está tudo normal?"
echo "Alertas do Prometheus também chegam lá (perfil observability: docker compose --profile observability up -d)."
