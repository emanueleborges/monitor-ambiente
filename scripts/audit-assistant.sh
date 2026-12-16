#!/usr/bin/env bash
# Auditoria de lentidão do assistente (modelo de linguagem local no Raspberry Pi 5).
# Uso (no Pi, dentro da pasta do projeto):  bash scripts/audit-assistant.sh
# Gera um relatório na tela e em audit-assistant-<data>.txt para você compartilhar.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
OUT="audit-assistant-$(date +%Y%m%d-%H%M%S).txt"
exec > >(tee "$OUT") 2>&1

MODEL=$(grep -E '^ASSISTANT_MODEL=' .env 2>/dev/null | cut -d= -f2-); MODEL=${MODEL:-qwen3.5:2b}
FINDINGS=()
add() { FINDINGS+=("$1"); }
hr() { printf '\n== %s ==\n' "$1"; }

hr "1. Hardware e sistema"
MODEL_PI=$(tr -d '\0' < /proc/device-tree/model 2>/dev/null || echo "?")
echo "placa: $MODEL_PI | arquitetura: $(uname -m) | kernel: $(uname -r)"
MEM_TOTAL=$(free -m | awk '/^Mem:/{print $2}'); MEM_AVAIL=$(free -m | awk '/^Mem:/{print $7}'); SWAP_USED=$(free -m | awk '/^Swap:/{print $3}')
echo "RAM: ${MEM_TOTAL} MB total, ${MEM_AVAIL} MB disponível | swap em uso: ${SWAP_USED} MB"
echo "carga (1/5/15 min): $(cut -d' ' -f1-3 /proc/loadavg) | núcleos: $(nproc)"
GOV=$(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor 2>/dev/null || echo "?")
CUR=$(( $(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq 2>/dev/null || echo 0) / 1000 ))
MAX=$(( $(cat /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq 2>/dev/null || echo 0) / 1000 ))
echo "CPU: ${CUR} MHz agora, máximo ${MAX} MHz, governor=${GOV}"
case "$(uname -m)" in armv6l|armv7l) add "CRÍTICO: sistema 32-bit; o modelo roda bem mais devagar. Use o Raspberry Pi OS (64-bit)." ;; esac
[ "${SWAP_USED:-0}" -gt 300 ] && add "MEMÓRIA: ${SWAP_USED} MB em swap. O modelo pode estar sendo lido do cartão em vez da RAM; desligue Grafana/Prometheus ou use um modelo menor."
[ "${MEM_AVAIL:-0}" -lt 1500 ] && add "MEMÓRIA: só ${MEM_AVAIL} MB livres; pouco para o modelo (~2–3 GB)."

if command -v vcgencmd >/dev/null; then
  TEMP=$(vcgencmd measure_temp | grep -oE '[0-9]+\.[0-9]+')
  THR=$(vcgencmd get_throttled | cut -d= -f2)
  echo "temperatura: ${TEMP} °C | get_throttled=${THR}"
  T=$((THR))
  (( T & 0x1 ))     && add "ENERGIA: subtensão AGORA. A fonte não entrega 5 V/5 A; use a fonte oficial de 27 W."
  (( T & 0x10000 )) && add "ENERGIA: houve subtensão desde o boot (fonte fraca ou cabo ruim)."
  (( T & 0x4 ))     && add "CALOR: a CPU está sendo desacelerada AGORA. Instale o Active Cooler / ventilador."
  (( T & 0x40000 )) && add "CALOR: a CPU já foi desacelerada desde o boot. Gerar texto esquenta o Pi; use cooler ativo."
  (( T & 0x8 ))     && add "CALOR: limite suave de temperatura atingido agora (~80 °C)."
  awk -v t="$TEMP" 'BEGIN{exit !(t>75)}' && add "CALOR: ${TEMP} °C em repouso já é alto; sob carga vai desacelerar."
else
  echo "vcgencmd indisponível (rodando fora do Raspberry Pi OS?)"
fi
[ "$GOV" != "?" ] && [ "$GOV" != "ondemand" ] && [ "$GOV" != "performance" ] && add "CPU: governor '$GOV' pode manter a CPU lenta; o padrão do Pi é 'ondemand'."

ROOT=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)
DEV=$(findmnt -no SOURCE --target "$ROOT" 2>/dev/null || echo "?")
echo "disco dos contêineres/modelos: $DEV"
case "$DEV" in
  *mmcblk*) echo "  -> cartão microSD (leitura típica 40–90 MB/s)"; SDCARD=1 ;;
  *nvme*) echo "  -> SSD NVMe (rápido)"; SDCARD=0 ;;
  *sd*) echo "  -> disco USB"; SDCARD=0 ;;
  *) SDCARD=0 ;;
esac

hr "2. Contêineres (uso agora)"
docker compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}' 2>/dev/null
docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' 2>/dev/null
if ! grep -qx ollama <<< "$(docker compose ps --services --status running 2>/dev/null)"; then
  add "CRÍTICO: o Ollama não está rodando. Rode: bash scripts/setup-assistant.sh"
  hr "Diagnóstico"; printf ' - %s\n' "${FINDINGS[@]}"; exit 1
fi

hr "3. Ollama e modelo"
docker compose exec -T ollama ollama --version 2>/dev/null
echo "--- modelos carregados na RAM (ollama ps):"
docker compose exec -T ollama ollama ps 2>/dev/null
echo "--- detalhes do modelo $MODEL:"
docker compose exec -T ollama ollama show "$MODEL" 2>/dev/null | sed -n '1,20p'
echo "--- configuração do backend:"
docker compose exec -T backend sh -c 'env | grep -E "^(ASSISTANT_|OLLAMA_URL)" | sort' 2>/dev/null
docker compose exec -T ollama sh -c 'env | grep -E "^OLLAMA_" | sort' 2>/dev/null

hr "4. Benchmark com o contexto real (leva de 1 a 3 minutos)"
BENCH=$(docker compose exec -T backend node --input-type=module - < scripts/assistant-bench.mjs 2>&1)
echo "$BENCH" | grep -v '^BENCH_JSON='
JSON=$(echo "$BENCH" | grep '^BENCH_JSON=' | cut -d= -f2-)

if [ -n "$JSON" ]; then
  # Regras de diagnóstico sobre os números medidos
  while IFS= read -r line; do add "$line"; done < <(python3 - "$JSON" "${SDCARD:-0}" <<'PY'
import json, sys
d = json.loads(sys.argv[1]); sd = sys.argv[2] == "1"
r1, r2, r3 = d["runs"]
out = []
if r1["loadS"] > 2:
    msg = f"CARGA FRIA: {r1['loadS']:.0f} s só para carregar o modelo na RAM"
    msg += " (lendo do cartão SD)." if sd else "."
    msg += " Mantenha o modelo sempre carregado (ASSISTANT_KEEP_ALIVE=-1) e deixe o aquecimento ligado."
    out.append(msg)
if r2["loadS"] > 2:
    out.append(f"RECARGA: o modelo foi recarregado de novo na 2ª pergunta ({r2['loadS']:.0f} s). Opções diferentes entre pedidos (num_ctx) ou falta de RAM fazem o Ollama descarregar o modelo.")
if any(r["thinkingChars"] > 0 for r in d["runs"]):
    out.append("RACIOCÍNIO ESCONDIDO: o modelo gera 'thinking' mesmo com think=false; o usuário espera sem ver nada. Atualize o Ollama (docker compose pull ollama) ou use qwen2.5:1.5b.")
if r1["prefillTps"] and r1["prefillTps"] < 40:
    out.append(f"LEITURA LENTA: {r1['prefillTps']:.0f} tokens/s lendo o prompt ({r1['promptTokens']} tokens = {r1['prefillS']:.0f} s antes da 1ª palavra). Modelo menor ou CPU desacelerada.")
if r2["promptTokens"] and r1["promptTokens"] and r2["promptTokens"] >= r1["promptTokens"] * 0.9:
    out.append("CACHE: a 2ª pergunta leu o prompt inteiro de novo (o cache de prefixo não foi aproveitado).")
if r1["genTps"] and r1["genTps"] < 5:
    out.append(f"ESCRITA LENTA: {r1['genTps']:.1f} tokens/s. Para 2B no Pi 5 o esperado é ~6–10; abaixo disso, verifique calor/fonte ou use um modelo menor (qwen2.5:1.5b).")
if r1["genTokens"] >= 200:
    out.append(f"RESPOSTA LONGA: {r1['genTokens']} tokens gerados. Reduza ASSISTANT_NUM_PREDICT ou peça respostas mais curtas.")
bottleneck = max((("carregar o modelo", r1["loadS"]), ("ler o prompt", r1["prefillS"]), ("escrever a resposta", r1["genS"])), key=lambda x: x[1])
out.append(f"GARGALO da 1ª resposta: {bottleneck[0]} ({bottleneck[1]:.0f} s de {r1['wallS']:.0f} s).")
print("\n".join(out))
PY
)
else
  add "O benchmark falhou: veja a saída acima (modelo baixado? backend rodando?)."
fi

hr "Diagnóstico"
if [ ${#FINDINGS[@]} -eq 0 ]; then echo " - Nada fora do esperado."; else printf ' - %s\n' "${FINDINGS[@]}"; fi
echo
echo "Relatório salvo em: $OUT"
