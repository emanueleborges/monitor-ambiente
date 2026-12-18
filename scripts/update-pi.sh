#!/usr/bin/env bash
# Atualiza o projeto no Pi a partir de um zip novo, mantendo .env, dados e modelos.
# Uso:  bash update-pi.sh <zip-novo> [pasta-do-projeto]
#   ex.: bash update-pi.sh ~/Downloads/env-monitor-ai.zip ~/Downloads/env-monitor-ai
set -euo pipefail
ZIP=$(realpath "${1:?informe o caminho do zip novo}")
DIR=$(realpath "${2:-$(dirname "$0")/..}")
[ -f "$DIR/docker-compose.yml" ] || { echo "$DIR não parece ser a pasta do projeto" >&2; exit 1; }
command -v rsync >/dev/null || sudo apt-get install -y rsync
BACKUP="$DIR.bak-$(date +%Y%m%d-%H%M%S)"

echo "==> Backup da versão atual em $BACKUP"
# mosquitto/passwd pertence ao usuário do broker (1883) e não é legível por você; ele é refeito a partir
# de secrets/ por scripts/setup-mqtt-security.sh, então fica fora do backup em vez de abortar a atualização.
rsync -a --exclude /mosquitto/passwd "$DIR/" "$BACKUP/"

echo "==> Extraindo a versão nova"
TMP=$(mktemp -d)
unzip -q "$ZIP" -d "$TMP"
SRC="$TMP/env-monitor-ai"
[ -d "$SRC" ] || { echo "O zip não contém a pasta env-monitor-ai" >&2; exit 1; }

# Preserva configurações locais e o modelo retreinado com os seus dados
[ -f "$DIR/.env" ] && cp "$DIR/.env" "$SRC/.env"
[ -f "$DIR/ml/models/meta.json" ] && grep -q '"source": "csv:' "$DIR/ml/models/meta.json" && cp "$DIR"/ml/models/* "$SRC/ml/models/"
[ -f "$DIR/firmware/include/config.h" ] && cp "$DIR/firmware/include/config.h" "$SRC/firmware/include/config.h"
[ -f "$DIR/LICENSE" ] && ! grep -q '\[SEU NOME\]' "$DIR/LICENSE" && cp "$DIR/LICENSE" "$SRC/LICENSE"

# secrets/ e mosquitto/passwd: senhas e chaves do modo seguro (nunca vêm no zip, nunca são apagadas)
rsync -a --delete --exclude .git --exclude node_modules --exclude dist --exclude "audit-assistant-*.txt" \
  --exclude /secrets/ --exclude /mosquitto/passwd "$SRC/" "$DIR/"
rm -rf "$TMP"

if [ -f "$DIR/.env" ] && ! grep -q '^ASSISTANT_MODEL=' "$DIR/.env"; then
  echo "==> Adicionando as novas opções ao .env"
  grep -E '^(TZ|ASSISTANT_MODEL)=' "$DIR/.env.example" >> "$DIR/.env"
fi

echo "==> Atualizando os serviços (os dados nos volumes do Docker são mantidos)"
cd "$DIR"
if docker compose pull --ignore-pull-failures --quiet && [ "${BUILD_LOCAL:-0}" != "1" ]; then
  docker compose up -d
else
  docker compose up -d --build
fi
docker compose ps
echo
echo "Atualizado. Se algo der errado, a versão anterior está em $BACKUP"
