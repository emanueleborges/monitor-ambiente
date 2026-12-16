#!/usr/bin/env bash
# Ativa o assistente: sobe o Ollama e baixa o modelo de linguagem (uma vez, ~1,5–3 GB).
# Uso (no Pi, dentro da pasta do projeto):  bash scripts/setup-assistant.sh
set -euo pipefail
cd "$(dirname "$0")/.."

MODEL=$(grep -E '^ASSISTANT_MODEL=' .env 2>/dev/null | cut -d= -f2- || true)
MODEL=${MODEL:-qwen3.5:2b}

echo "==> Subindo o Ollama"
docker compose --profile assistant up -d ollama

echo "==> Esperando o Ollama responder"
for _ in $(seq 30); do
  docker compose exec -T ollama ollama list >/dev/null 2>&1 && break
  sleep 2
done

echo "==> Baixando o modelo $MODEL (pode levar alguns minutos)"
docker compose exec -T ollama ollama pull "$MODEL"

echo "==> Reiniciando o backend: ele carrega o modelo na RAM e aquece o cache sozinho"
# (não use "ollama run" para aquecer: opções diferentes das do backend forçam uma recarga)
docker compose up -d --force-recreate backend

echo
echo "Pronto! Abra o painel e use a aba \"Assistente\"."
echo "A primeira resposta pode levar até 1 min enquanto o modelo termina de carregar."
echo "Lento? Rode a auditoria:  bash scripts/audit-assistant.sh"
