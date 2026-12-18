#!/usr/bin/env bash
# Ativa o modo seguro do MQTT: senha para todo mundo, permissões por usuário e mensagens assinadas.
#
# Uso (no Pi, dentro da pasta do projeto):
#   bash scripts/setup-mqtt-security.sh sala quarto     # nomes (DEVICE_ID) dos seus sensores
#   bash scripts/setup-mqtt-security.sh --monitor sala  # transição: aceita mensagens sem assinatura, mas avisa
#   bash scripts/setup-mqtt-security.sh --rotate sala   # chave e senha novas para o sensor (vazou? trocou a placa?)
#
# Pode rodar de novo para acrescentar sensores: senhas e chaves já criadas são mantidas.
# Tudo o que é segredo fica em secrets/ e no .env, que não vão para o GitHub.
set -euo pipefail
cd "$(dirname "$0")/.." || exit 1

MODE=enforce
ROTATE=0
SENSORS=()
for a in "$@"; do
  case "$a" in
    --monitor) MODE=monitor ;;
    --rotate) ROTATE=1 ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) [[ "$a" =~ ^[a-zA-Z0-9_-]{1,32}$ ]] || { echo "Nome de sensor inválido: $a (use letras, números, - e _)" >&2; exit 1; }
       SENSORS+=("$a") ;;
  esac
done
[ ${#SENSORS[@]} -gt 0 ] || { echo "Informe os sensores. Ex.: bash $0 sala quarto" >&2; exit 1; }

mkdir -p secrets
# o Docker cria a pasta como root se ela não existia quando o compose subiu
[ -w secrets ] || sudo chown "$(id -u):$(id -g)" secrets
# 711: os contêineres (usuários sem privilégio) abrem o arquivo de chaves, mas ninguém lista a pasta
chmod 711 secrets
[ -f .env ] || cp .env.example .env
CRED=secrets/mqtt-credentials.json

python3 - "$CRED" "$ROTATE" "${SENSORS[@]}" <<'PY'
import json, os, secrets, sys
path, rotate, sensors = sys.argv[1], sys.argv[2] == "1", sys.argv[3:]
data = json.load(open(path)) if os.path.exists(path) else {"services": {}, "sensors": {}}
for svc in ("backend", "inference", "ids", "sentinel", "simulator"):
    data["services"].setdefault(svc, secrets.token_hex(16))
for s in sensors:
    if rotate or s not in data["sensors"]:
        data["sensors"][s] = {"password": secrets.token_hex(16), "key": secrets.token_hex(32)}
old = os.umask(0o077)
json.dump(data, open(path, "w"), indent=2)
os.umask(old)
# Arquivo de chaves que o backend (e o simulador) leem para verificar/assinar as mensagens
json.dump({k: v["key"] for k, v in data["sensors"].items()}, open("secrets/device-keys.json", "w"), indent=2)
os.chmod("secrets/device-keys.json", 0o644)  # backend e simulador rodam com outro usuário; a pasta é 711
print("sensores com chave:", ", ".join(sorted(data["sensors"])))
PY

set_env() {  # set_env CHAVE VALOR
  if grep -q "^$1=" .env; then sed -i "s#^$1=.*#$1=$2#" .env; else echo "$1=$2" >> .env; fi
}
read_cred() { python3 -c "import json,sys; d=json.load(open('$CRED')); print($1)"; }

set_env MOSQUITTO_CONF mosquitto.secure.conf
set_env SIGNATURE_MODE "$MODE"
for svc in backend inference ids sentinel simulator; do
  set_env "MQTT_$(echo "$svc" | tr '[:lower:]' '[:upper:]')_PASSWORD" "$(read_cred "d['services']['$svc']")"
done
chmod 600 .env

echo "==> Gerando o arquivo de senhas do broker (com hash; as senhas em texto ficam só em secrets/)"
USERS_ARGS=$(python3 -c "
import json, shlex
d = json.load(open('$CRED'))
pairs = list(d['services'].items()) + [(k, v['password']) for k, v in d['sensors'].items()]
print(' && '.join(f'mosquitto_passwd -b /m/passwd {shlex.quote(u)} {shlex.quote(p)}' for u, p in pairs))
")
docker run --rm -v "$PWD/mosquitto:/m" eclipse-mosquitto:2 sh -c \
  "umask 077 && rm -f /m/passwd && touch /m/passwd && $USERS_ARGS && chown 1883:1883 /m/passwd && chmod 0600 /m/passwd"

echo "==> Reiniciando broker e serviços com as credenciais novas"
docker compose up -d --force-recreate mosquitto backend inference ids sentinel
docker compose restart dashboard   # painéis antigos guardam o IP velho do backend
grep -qx simulator <<< "$(docker compose ps --services --status running)" && docker compose --profile demo up -d --force-recreate simulator

echo
echo "Pronto: broker exige senha, cada sensor só publica no próprio tópico e as mensagens precisam de assinatura (modo $MODE)."
echo
echo "Atualize o firmware de cada sensor em firmware/include/config.h:"
python3 - "$CRED" "${SENSORS[@]}" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
for s in sys.argv[2:]:
    c = d["sensors"][s]
    print(f"""
// ---- {s} ----
#define DEVICE_ID "{s}"
#define MQTT_USER "{s}"
#define MQTT_PASSWORD "{c['password']}"
#define DEVICE_KEY "{c['key']}"   // chave da assinatura HMAC: não compartilhe""")
PY
echo
echo "Sensores com o firmware antigo ficam desconectados até receberem estas linhas."
