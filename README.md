# EnvMon AI — monitor de ambiente com IA na borda

[![CI](https://github.com/emanueleborges/monitor-ambiente/actions/workflows/ci.yml/badge.svg)](https://github.com/emanueleborges/monitor-ambiente/actions/workflows/ci.yml)
![Testes](https://img.shields.io/badge/testes-95-brightgreen)
![Raspberry Pi 5](https://img.shields.io/badge/Raspberry%20Pi%205-arm64-c51a4a?logo=raspberrypi)
![ESP32-C3](https://img.shields.io/badge/ESP32--C3-RISC--V-e7352c?logo=espressif)
![Licença MIT](https://img.shields.io/badge/licen%C3%A7a-MIT-blue)

**ESP32-C3 + BME280 → MQTT → Raspberry Pi 5 rodando um detector de anomalias (LiteRT int8) → API NestJS → painel React na tela touch de 7".**

Sem nuvem: os dados nunca saem da sua rede, e a IA roda no próprio Raspberry Pi.

![Painel na tela grande](docs/dashboard-desktop.png)

<p align="center"><img src="docs/dashboard-pi7.png" width="560" alt="Painel na tela touch de 7 polegadas do Raspberry Pi"></p>

> 🇺🇸 **TL;DR (English):** low-cost indoor environment monitor. An ESP32-C3 streams temperature, humidity and pressure over MQTT; a 15 KB int8 autoencoder (LiteRT) on a Raspberry Pi 5 scores every reading for anomalies in ~0.1 ms; a NestJS API stores everything in SQLite and pushes live updates to a React dashboard over Socket.IO. A local 2B-parameter LLM (Ollama) answers questions about incidents in Portuguese, grounded on backend-computed facts. Layer-7 observability (Prometheus, Grafana, request IDs, rate limiting). One `docker compose up` on the Pi.

---

## O que ele faz

- **Mede** temperatura, umidade e pressão a cada 5 s, com um ou vários sensores ESP32-C3.
- **Detecta anomalias com IA na borda.** Um autoencoder aprende o padrão normal do ambiente e avisa quando algo foge dele: porta aberta, equipamento esquentando a sala, leitura espúria, falha do sensor.
- **Explica o alerta:** diz qual grandeza causou o desvio ("padrão anormal de umidade").
- **Mostra tudo ao vivo** num painel feito para a tela touch de 7" do Pi, que também funciona em qualquer navegador da rede e pode ser instalado como app (PWA).
- **Guarda o histórico** (30 dias por padrão) e **exporta CSV** para retreinar o modelo com os dados do *seu* ambiente.
- **IA também dentro do sensor (TinyML):** o mesmo autoencoder int8 do Pi roda no ESP32-C3, em C++ puro (7 KB de pesos), e manda a sua opinião junto com cada leitura assinada. Ele bate com o modelo do Pi em 99,99 % das decisões.
- **Vigia a própria saúde com IA:** a sentinela aprende como o Pi e os serviços se comportam (CPU, memória, temperatura, cartão SD, latência da API, MQTT, IA) e avisa no painel e no Telegram quando algo foge do padrão ou vai quebrar ("cartão SD cheio em ~3 dias"). Veja [Observabilidade com IA](#observabilidade-com-ia-sentinela).
- **Protege os próprios dados:** cada leitura sai do ESP32 assinada (HMAC-SHA256 + contador contra repetição), o broker exige senha por sensor, e um **IDS com IA** no Pi vigia o tráfego MQTT (força bruta, inundação, clientes novos e padrões fora do normal). Veja [Segurança](#segurança).

## Números do modelo

| | |
|---|---|
| Tamanho | **15 KB** (pesos e ativações em int8) |
| Tempo por inferência | **~0,1 ms** (1 thread de CPU) |
| Detecção, em teste com 40 anomalias injetadas | **40/40** (picos, porta aberta, aquecedor, falha de pressão) |
| Tempo mediano até o alerta | **15 s** |
| Falsos alarmes em dados limpos | **≤ 1 por dia** |

*Medido com dados sintéticos (`ml/train.py`). Com dados reais, retreine e confira os números que o script imprime.*

## Arquitetura

```mermaid
flowchart TB
  subgraph Sensores["Sensores · ESP32-C3 + BME280"]
    direction LR
    S1["sala<br/>TinyML int8 · HMAC"]
    S2["quarto<br/>TinyML int8 · HMAC"]
  end

  subgraph Pi["Raspberry Pi 5 · docker compose"]
    B[("Mosquitto<br/>senha + ACL por sensor")]
    API["Backend NestJS<br/>assinatura + anti-replay<br/>SQLite · REST · Socket.IO"]
    subgraph IAs["IA local"]
      direction LR
      I["Anomalias<br/>LiteRT int8"]
      IDS["IDS do MQTT"]
      SEN["Sentinela<br/>saúde do sistema"]
      L["Assistente<br/>Qwen 3.5 2B"]
    end
    R["Retreino semanal"]
    D["Painel React + uPlot"]
    OBS["Prometheus · Alertmanager · Grafana"]
  end

  subgraph Saidas["Onde você vê"]
    direction LR
    T["Tela 7''"]
    N["Celular / navegador"]
    TG["Telegram"]
  end

  S1 & S2 -- "leitura assinada" --> B
  B <--> API
  B -- "só verificadas" --> I
  B -. "log + tráfego" .-> IDS
  I & IDS & SEN -- "eventos" --> B
  R -- "modelo novo" --> I
  API <--> L
  OBS -. "métricas" .-> SEN
  OBS -- "alertas" --> API
  API --> D
  D --> T & N
  API --> TG
```

Prometheus lê o `/metrics` de todos os serviços. Mais detalhes (o caminho de uma leitura, tópicos, permissões, as três IAs e o TinyML) em [docs/arquitetura.md](docs/arquitetura.md).

**Como a IA decide.** A cada leitura, o serviço monta um vetor com o último minuto (12 leituras) de cada grandeza em três "visões": o valor, a variação entre leituras e o desvio em relação à média dos 10 minutos anteriores. O autoencoder tenta reconstruir esse vetor. O que é normal ele reconstrói bem; o que é estranho, não. Se o erro passa do limiar (calibrado no percentil 99,9 do erro normal) por duas leituras seguidas, abre um incidente. A referência de 10 minutos só aceita leituras consideradas normais, então o alerta termina assim que o ambiente volta ao normal. Duas regras fixas cobrem falhas de sensor: valor fisicamente impossível e leitura congelada.

## IA no próprio sensor (TinyML)

O autoencoder que roda no Pi também roda **dentro do ESP32-C3**:
- `ml/export_firmware.py` converte o `.tflite` int8 em `firmware/include/edge_model.h` (7,3 KB de pesos);
- `firmware/include/edge_detector.h` faz as mesmas contas do TFLite em C++ puro (~4 KB de RAM, sem biblioteca extra);
- cada leitura sai com `edgeScore`, `edgeAnomaly` e `edgeWorst`, protegidos pela mesma assinatura HMAC;
- o painel mostra "no sensor: normal/anomalia" no cartão da IA.

O teste `ml/tests/test_edge_firmware.py`, que roda no CI, compila o runtime C++ e compara com o LiteRT: em 17.149 janelas com anomalias, deu 0,06 % de diferença mediana e decisão igual em 99,99 %. Depois de um retreino, atualize o sensor com o comando em [docs/arquitetura.md](docs/arquitetura.md#tinyml-no-esp32-c3).

## Assistente com IA generativa local

Pergunte ao EnvMon em português: *"Por que deu o último alerta?"*, *"Resumo das últimas 24 horas"*, *"O que mudou na última hora?"*. Um modelo de linguagem pequeno (**Qwen 3.5 2B**, via [Ollama](https://ollama.com)) roda **no próprio Raspberry Pi 5**, e nem as perguntas nem os dados saem da sua rede.

<p align="center"><img src="docs/assistente-pi7.png" width="560" alt="Assistente na tela de 7 polegadas"></p>

**Como ele evita inventar coisas.** Modelos de 1–3B erram quando precisam buscar ou calcular sozinhos. Por isso o backend faz a parte exata: consulta o SQLite, calcula mínimos, máximos e médias, mede quanto durou cada incidente e compara "durante" com "nos 10 minutos antes". O modelo recebe esse resumo pronto, com a instrução de usar **só esses dados** e de deixar claro quando uma causa é hipótese. O texto exato que o modelo recebe fica em `GET /api/assistant/context?deviceId=sala`.

- **Streaming:** a resposta aparece palavra por palavra (Server-Sent Events, sem buffer no nginx).
- **Toque:** perguntas rápidas em botões, para a tela de 7", e um botão **Explicar** em cada incidente.
- **Proteção:** uma pergunta por vez (a CPU do Pi é uma só), limite de 10 perguntas/min por IP e perguntas de no máximo 300 caracteres.
- **Métricas:** tempo até a primeira palavra, duração, tokens/s e resultado de cada pergunta (`envmon_assistant_*`).

### Ativar (Pi 5 com 8 GB)

```bash
bash scripts/setup-assistant.sh
```

O script sobe o Ollama, baixa o modelo (~2 GB, uma vez só) e o deixa carregado na memória. Para trocar de modelo, mude `ASSISTANT_MODEL` no `.env` e rode o script de novo. `qwen2.5:1.5b` é mais rápido; `llama3.2:3b` é mais lento e um pouco melhor.

### Assistente lento? Faça a auditoria

```bash
bash scripts/audit-assistant.sh
```

O script verifica o Pi (temperatura, desaceleração por calor ou fonte fraca, RAM, swap, disco), os contêineres e o Ollama. Depois roda um benchmark com o contexto real e separa o tempo de cada resposta em três etapas:

| Etapa | O que é | Como reduzir |
|---|---|---|
| **Carregar o modelo** | ler ~2 GB do cartão SD para a RAM | modelo sempre carregado (`ASSISTANT_KEEP_ALIVE=-1`, padrão) e aquecimento quando o backend sobe |
| **Ler o prompt** (*prefill*) | o modelo processar as regras e os dados antes da 1ª palavra | as regras ficam no cache entre perguntas; só 3 incidentes entram no contexto |
| **Escrever a resposta** | gerar token a token | respostas curtas (`ASSISTANT_NUM_PREDICT=220`) ou um modelo menor (`qwen2.5:1.5b`) |

O relatório termina com um diagnóstico (ex.: "CALOR: a CPU já foi desacelerada", "RACIOCÍNIO ESCONDIDO", "GARGALO: escrever a resposta") e é salvo em `audit-assistant-<data>.txt`. O painel também mostra essa divisão embaixo de cada resposta, e o Grafana tem uma seção do assistente com alertas de lentidão e de recarga do modelo.

## Retreino automático semanal

O ambiente muda com as estações, com móveis e aparelhos novos. Toda semana (padrão: **domingo às 03:00**), o próprio Pi retreina o detector com os seus dados:

1. **Baixa** pela API as leituras reais dos últimos 14 dias de todos os sensores.
2. **Limpa:** remove os períodos de incidente (com margem antes e depois), para o modelo não aprender uma anomalia como "normal".
3. **Treina** um candidato e o quantiza em int8, como o modelo original.
4. **Compara** o candidato com o modelo atual nos **mesmos dados recentes**, que nenhum dos dois viu no treino: falsos alarmes por dia e detecção de anomalias injetadas nesses dados.
5. **Só troca se o candidato for pelo menos tão bom.** Ele precisa detectar ≥ 85% dos eventos, não pode perder mais de 5 pontos de detecção e pode ter no máximo +0,5 falso alarme por dia.
6. **Avisa no Telegram** com os números de antes e depois e guarda os 4 modelos anteriores em `history/`.

O serviço de inferência percebe o arquivo novo e **troca de modelo sem reiniciar**, reaproveitando o histórico de leituras de cada sensor (não precisa de novo aquecimento). Se o arquivo novo estiver incompatível, ele mantém o modelo atual.

```bash
docker compose --profile retrain up -d retrainer
```

- **Retreinar agora:** `docker compose --profile retrain run --rm retrainer python retrain.py --now`
- **Só testar, sem trocar:** acrescente `--dry-run`. O resultado fica em `last_retrain.json`.
- **Dia, hora e quantidade de dados:** `RETRAIN_WEEKDAY`, `RETRAIN_HOUR`, `RETRAIN_DAYS` e `RETRAIN_MIN_DAYS` no `.env`.
- **Privacidade:** o modelo retreinado fica num volume do Docker (`models-active`), **fora do git**: o repositório continua com o modelo sintético, e os seus dados não vão parar no GitHub.

O treino usa o TensorFlow (imagem `trainer`, publicada pelo CI para arm64), com no máximo 3 núcleos e 3 GB de RAM, para não travar o resto do Pi. O tempo depende da quantidade de dados e fica registrado em `last_retrain.json` (`duration_s`). O painel e o comando `/status` do Telegram mostram qual modelo está ativo, e o Grafana mostra a idade do modelo e as trocas.

## Notificações no Telegram

- **Incidente aberto:** mensagem com o motivo, as leituras e o link do painel. Uns 45 s depois, a **explicação do assistente** chega como resposta na mesma conversa.
- **Incidente encerrado:** "voltou ao normal depois de X min", também como resposta.
- **Alertas do sistema** (Prometheus → Alertmanager): sensor silencioso, broker fora do ar, IA parada, API lenta...
- **Comandos:** `/status`, `/incidentes`, `/seguranca`, `/sistema`, `/pergunte <texto>` (ou a pergunta direto, sem comando; `/pergunte quarto: ...` escolhe o sensor).
- **Anti-spam:** no máximo um aviso de incidente por sensor a cada 10 min (`TELEGRAM_COOLDOWN_MIN`).
- **Privado:** o bot só obedece ao chat configurado; qualquer outro recebe uma recusa.

### Ativar

```bash
bash scripts/setup-telegram.sh
```

O script ensina a criar o bot no @BotFather, valida o token, descobre o id da sua conversa (ou de um grupo), grava tudo no `.env` (que não vai para o GitHub) e manda uma mensagem de teste.

Para receber também os alertas do Prometheus:

```bash
docker compose --profile observability up -d
```

O Alertmanager (`http://<ip-do-pi>:9093`) agrupa e deduplica os alertas e os entrega ao backend, que manda ao Telegram. Assim o token do bot fica num lugar só. Para silenciar um alerta durante uma manutenção, use a página do Alertmanager.

## Observabilidade com IA (sentinela)

O serviço `sentinel` olha o sistema inteiro a cada minuto e diz, em português, **o que está estranho e qual é o normal**. Ele lê:
- o próprio Pi, direto do `/proc` e do `/sys` (só leitura): CPU, memória, carga, temperatura, limitação do firmware e espaço do cartão SD;
- o Prometheus: latência e erros da API, mensagens MQTT, tempo da IA, memória e event loop do backend, serviços fora do ar e sensores sem leitura.

Ele trabalha em três camadas:

| Camada | Quando avisa | Exemplo |
|---|---|---|
| **Limites do Pi** (desde o 1º minuto) | temperatura ≥ 80 °C, fonte fraca (subtensão), CPU freada, cartão ≥ 90 % | "🔌 Raspberry Pi limitado agora: subtensão (fonte fraca) · 💡 use a fonte oficial de 27 W" |
| **Previsão** | a tendência de temperatura, memória ou disco cruza o limite em breve | "📈 Cartão SD usado deve chegar a 90 % em ~3,2 dias" |
| **IA de anomalias** (depois de 24 h aprendendo) | 3 minutos seguidos fora do padrão aprendido, mesmo sem nenhum limite fixo | "🧠 Sistema fora do padrão · Latência da API (p95) 900 ms (normal 9–12 ms) · Atraso do event loop 350 ms (normal 11–12 ms)" |

A IA é um Isolation Forest em numpy (o mesmo do IDS) sobre as 14 métricas em escala log, mais uma checagem de "além do maior/menor valor já visto". Ela pega combinações que nenhuma regra fixa pegaria, como sensores parados com o resto saudável ou a API lenta com a CPU normal, e retreina sozinha uma vez por dia com a última semana. Quando o sistema volta ao normal, ela avisa também.

**Aprendizado contínuo:** se um desvio dura 6 h (12 h no IDS) sem nenhum sinal de ataque ou de limite físico, por exemplo um sensor novo ou uma versão nova do backend usando mais memória, a IA o aceita como o novo normal: retreina e avisa "🔄 novo padrão aprendido". Testei o **river** (aprendizado online) para isso, mas ele não separou os ataques do tráfego normal nos nossos dados; os números estão em [docs/arquitetura.md](docs/arquitetura.md#por-que-não-o-river-aprendizado-online).

<p align="center"><img src="docs/sistema-pi7.png" width="560" alt="Aba Sistema na tela de 7 polegadas: cada métrica com a faixa normal aprendida"></p>

**Onde ver:** aba **Sistema** do painel, com cada métrica, a faixa normal e a previsão (a aba continua aparecendo mesmo quando nenhum sensor está conectado); `/sistema` no Telegram; linha "Sistema" no Grafana.

O Prometheus (perfil `observability`) é opcional: sem ele, a sentinela vigia só as métricas do Pi. No modo seguro do MQTT, rode `bash scripts/setup-mqtt-security.sh <seus sensores>` de novo para criar o usuário `sentinel` (as senhas e chaves que já existem são mantidas).

> O retreino semanal (domingo, 3 h) usa bastante CPU e pode aparecer uma vez como "fora do padrão" com a CPU alta. É esperado.

## Observabilidade da camada 7

A camada 7 do modelo OSI é a de aplicação: HTTP, a API REST, o WebSocket do painel e as mensagens MQTT. Tudo o que entra e sai nela é medido, registrado e protegido:

| Pilar | Como está implementado |
|---|---|
| **Métricas** | Taxa, erros e latência (p50/p95/p99) **por rota e por status**, painéis conectados, mensagens MQTT por tipo e rejeitadas, sensores ativos, memória e *event loop* do Node, tempo de inferência e resultados da IA. Formato Prometheus (`prom-client` no NestJS, `prometheus_client` na IA). |
| **Logs estruturados** | Uma linha JSON por evento no nginx, no backend e na IA. Erros 5xx saem como `error`, 4xx como `warn`. |
| **Rastreamento de requisições** | O nginx gera um `X-Request-Id`, repassa ao backend e devolve ao navegador. O **mesmo id** aparece no log do nginx e no do backend. |
| **Painel em tempo real** | Grafana com o painel *EnvMon AI · Observabilidade da camada 7*, já provisionado: API, ingestão MQTT, IA e sensores, com os incidentes da IA marcados nos gráficos. |
| **Proteção (o papel de um WAF)** | Limite de taxa e de conexões por IP no nginx (e de novo no backend), timeouts contra conexões lentas (*slowloris*), bloqueio de varreduras (`.env`, `.php`, `wp-admin`...), API **somente leitura** (outros métodos → 403), corpo máximo de 16 KB, cabeçalhos de segurança (CSP, `X-Frame-Options`, `nosniff`...) e `/api/metrics` invisível de fora. |
| **Alertas** | Regras no Prometheus: taxa de erro alta, API lenta, possível abuso (429), excesso de 4xx, sensor silencioso, broker desconectado, IA fora do ar, mensagens MQTT malformadas e incidente aberto pela IA. |

### Como usar

```bash
docker compose --profile observability up -d
```

- **Grafana:** `http://<ip-do-pi>:3001` (usuário `admin`, senha em `GRAFANA_PASSWORD` no `.env`)
- **Prometheus e alertas:** `http://<ip-do-pi>:9090/alerts`
- **Seguir uma requisição de ponta a ponta:** pegue o `X-Request-Id` da resposta (DevTools → Network) e procure nos logs:
  ```bash
  docker compose logs dashboard backend | grep <request-id>
  ```
- **Só os erros do backend**, com `jq`:
  ```bash
  docker compose logs --no-log-prefix backend | jq -c 'select(.level=="error" or .level=="warn")'
  ```

Prometheus e Grafana juntos usam cerca de 300–400 MB de RAM, o que cabe num Pi 5 de 2 GB. Os dados do Prometheus ficam limitados a 15 dias e 2 GB, para proteger o cartão SD.

> **Fora do escopo, de propósito:** TLS (o tráfego fica na rede de casa; para acesso externo, use uma VPN como Tailscale ou um proxy com HTTPS na frente) e rastreamento distribuído com OpenTelemetry (pesado demais para o Pi; o `X-Request-Id` cobre a correlação aqui).

## Hardware

| Item | Observação |
|---|---|
| Raspberry Pi 5 (2 GB ou mais) | com fonte oficial de 27 W (5 V / 5 A) |
| Cartão microSD de 32 GB ou mais | com Raspberry Pi OS (64-bit) |
| Tela touch de 7" (opcional) | o painel também abre em qualquer navegador |
| ESP32-C3 (ex.: Super Mini, ESP32-C3FH4) | um por ambiente monitorado |
| Módulo BME280 (I2C) | **BME**280, não BMP280 (o BMP não mede umidade) |

### Ligação BME280 → ESP32-C3 Super Mini

| BME280 | ESP32-C3 |
|---|---|
| VIN / VCC | 3V3 |
| GND | GND |
| SDA | GPIO 8 |
| SCL | GPIO 9 |

O firmware procura o sensor nos endereços `0x76` e `0x77` automaticamente.

## Como rodar

### 1. Raspberry Pi

Grave o **Raspberry Pi OS (64-bit)** com o Raspberry Pi Imager (ative o SSH e configure o Wi-Fi nas opções). Depois, no Pi:

```bash
git clone https://github.com/emanueleborges/monitor-ambiente.git
cd monitor-ambiente
bash scripts/setup-pi.sh      # instala o Docker na 1ª vez; rode de novo depois de reiniciar a sessão
```

O painel fica em `http://<ip-do-pi>` (ou `http://<hostname>.local`).

**Sem sensor ainda?** Suba sensores simulados:

```bash
docker compose --profile demo up -d simulator
```

**Tela de 7" em tela cheia ao ligar:**

```bash
bash scripts/kiosk.sh && sudo reboot
```

> A IA precisa de ~11 minutos de leituras de um sensor antes da primeira análise (10 min de referência + 1 min de janela). Até lá, o card da IA mostra "Aquecendo".

**Subir sozinho ao ligar o Pi:**

```bash
bash scripts/install-autostart.sh
```

Cria o serviço `envmon` no systemd, que roda `docker compose up -d` a cada boot. As partes opcionais que sobem junto ficam em `COMPOSE_PROFILES` no `.env` (ex.: `COMPOSE_PROFILES=observability,assistant,retrain`). Dica: fixe o IP do Pi (reserva de DHCP no roteador) porque o firmware aponta para ele.

### Atualizar uma instalação existente

Copie o zip novo para o Pi (`scp env-monitor-ai.zip ia@raspberrypi.local:~/Downloads/`) e, no Pi:

```bash
cd ~/Downloads
unzip -o -q env-monitor-ai.zip -d /tmp/envmon-novo
bash /tmp/envmon-novo/env-monitor-ai/scripts/update-pi.sh ~/Downloads/env-monitor-ai.zip ~/Downloads/env-monitor-ai
```

O script faz backup da pasta atual e mantém o `.env`, o `config.h` do firmware, as senhas e chaves (`secrets/`, `mosquitto/passwd`), um modelo retreinado com os seus dados e todos os dados nos volumes do Docker.

> Se o zip trouxer um serviço novo antes de as imagens dele estarem no GitHub (PR ainda não aprovado), rode com `BUILD_LOCAL=1` na frente para compilar no Pi.

### 2. Firmware do ESP32-C3 ([PlatformIO](https://platformio.org/))

```bash
cd firmware
cp include/config.example.h include/config.h   # preencha Wi-Fi, IP do Pi e DEVICE_ID
pio run -t upload
pio device monitor
```

Use um `DEVICE_ID` diferente para cada sensor (`sala`, `quarto`, `laboratorio`...). Eles aparecem sozinhos no painel.

### 3. Retreinar com os seus dados (depois de 3+ dias coletando)

O modelo que vem no repositório foi treinado com dados sintéticos. Ele funciona, mas fica muito melhor com dados do seu ambiente. O jeito mais simples é ligar o [retreino automático](#retreino-automático-semanal), que faz tudo sozinho toda semana. Para retreinar agora:

```bash
docker compose --profile retrain run --rm retrainer python retrain.py --now
```

## Qualidade e CI

Cada push no GitHub roda o workflow [CI](.github/workflows/ci.yml):

| Job | O que verifica |
|---|---|
| **Backend** | tipos, build e **39 testes** (`node:test`): validação de payloads, incidentes no SQLite, contexto do assistente, Telegram, assinatura HMAC (vetor gerado pelo código C do firmware), replay, modos enforce/monitor/off e a API inteira de ponta a ponta (validação, métricas, `X-Request-Id`, SSE, webhook) |
| **IA** | **56 testes** (`pytest`): paridade do TinyML (C++ do firmware x LiteRT), adaptação a novo normal, sentinela (leitura do Pi, previsão, limites, API lenta, sensores parados, sem Prometheus), IDS (parser do log real do Mosquitto, regras, Isolation Forest, aprendizado) e com o modelo LiteRT real: treino e inferência geram o mesmo vetor, zero falso alarme em 6 h de dados limpos, detecção de cada tipo de evento, regras de falha de sensor, limpeza dos incidentes no retreino, regras de decisão, agenda semanal, troca de modelo sem reiniciar e proteção contra *path traversal* ao gravar modelos |
| **Painel** | tipos e build de produção |
| **Firmware** | compila o ESP32-C3 com PlatformIO |
| **Configurações** | `docker compose config`, `promtool` (Prometheus e regras), `amtool` (Alertmanager), `nginx -t` e `shellcheck` |
| **Imagens** | só na `main`, com tudo verde: publica as imagens **ARM64** (backend, painel, inferência e treino) no GitHub Container Registry, compiladas num runner ARM nativo |

Com as imagens prontas, o Pi só baixa (`docker compose pull`) em vez de compilar por ~15 minutos. Para compilar localmente mesmo assim: `BUILD_LOCAL=1 bash scripts/setup-pi.sh`.

> Na primeira publicação, confira em **github.com/emanueleborges?tab=packages** se os pacotes `monitor-ambiente-*` estão **públicos** (Package settings → Change visibility); assim o Pi baixa sem login.

### Segurança da cadeia de suprimentos

| Risco | Proteção |
|---|---|
| Action do GitHub trocada por código malicioso | todas as actions fixadas pelo **hash completo do commit** (o comentário mostra a versão; o Dependabot atualiza os dois juntos) |
| Pacote npm executando código ao instalar | `npm ci --ignore-scripts` no CI e nos Dockerfiles |
| Pacote Python adulterado ou versão inesperada | arquivos `.lock` com **hash de cada pacote** (`--require-hashes`) e **só wheels pré-compiladas** (`--only-binary :all:`), válidos para x86 e ARM64 |
| Contêiner comprometido com acesso de root | backend (`node`), IA (`nobody`), treino (`envmon`, uid 10001) e nginx (`nginx-unprivileged`) rodam **sem root** |
| Arquivo de modelo adulterado escrevendo fora da pasta | `save_model` só grava em pastas permitidas e valida a versão lida do `meta.json` antes de usá-la num caminho |

Depois de mudar um `requirements*.txt`, gere os locks de novo (precisa do [uv](https://docs.astral.sh/uv/)):

```bash
cd ml
for f in requirements requirements-dev requirements-train; do
  uv pip compile $f.txt -c constraints.txt --universal --generate-hashes --python-version 3.12 -o $f.lock
done
cd ../firmware && uv pip compile requirements-ci.txt --universal --generate-hashes --python-version 3.12 -o requirements-ci.lock
```

Rodar os testes no seu computador:

```bash
cd backend && npm test
cd ml && pip install --require-hashes --only-binary :all: -r requirements-dev.lock && python -m pytest tests
```

## Desenvolvimento local (sem Pi)

```bash
docker run -d -p 1883:1883 eclipse-mosquitto:2 mosquitto -c /mosquitto-no-auth.conf
cd backend && npm install && npm run dev                       # API em :3000
cd ml && pip install -r requirements.txt && python service.py  # IA
cd ml && python simulate.py --speed 10 --anomaly-every 60      # sensores simulados, 10x mais rápido
cd dashboard && npm install && npm run dev                     # painel em :5173
```

No simulador, digite `s` (pico), `p` (porta aberta), `h` (aquecedor) ou `g` (falha de pressão) e Enter para provocar uma anomalia na hora.

## Referência

### Tópicos MQTT

| Tópico | Quem publica | Conteúdo |
|---|---|---|
| `envmon/<id>/telemetry` | ESP32-C3 | `{"deviceId","boot","seq","temperature","humidity","pressure","rssi","uptimeMs","sig"}` |
| `envmon/<id>/status` | ESP32-C3 (retido + Last Will) | `online` / `offline` |
| `envmon/<id>/verified` | backend | leitura aceita (assinatura e contador conferidos), sem o `sig` |
| `envmon/<id>/anomaly` | serviço de IA | `{"score","threshold","isAnomaly","source","reason","components",...}` |
| `envmon/_inference/status` | serviço de IA (retido) | versão, tamanho e limiar do modelo |
| `envmon/_security/rejected` | backend | `{"deviceId","reason","ts"}` de cada leitura descartada |
| `envmon/_ids/event` | IDS | `{"kind","deviceId","detail"}` de cada detecção |
| `envmon/_ids/status` | IDS (retido) | aprendendo/ativo, progresso, limiar, última pontuação |
| `envmon/_sentinel/event` | sentinela | `{"kind","title","detail"}` de cada alerta do sistema |
| `envmon/_sentinel/status` | sentinela (retido) | estado, saúde de cada métrica, previsões |

### API REST

| Rota | Descrição |
|---|---|
| `GET /api/health` | status do broker, do modelo e contadores |
| `GET /api/devices` | sensores com última leitura, pontuação e incidente aberto |
| `GET /api/readings?deviceId&from&to&points` | série temporal agregada (máx. `points` pontos) |
| `GET /api/scores?deviceId&from&to&points` | pontuação da IA no tempo |
| `GET /api/alerts?deviceId&limit` | incidentes (início, fim, motivo, pico) |
| `GET /api/stats?deviceId&hours` | mínimo, máximo e média no período |
| `GET /api/readings/export.csv?deviceId&from&to` | exportação para retreino |
| `GET /api/assistant/ask?deviceId&q` | pergunta ao assistente; resposta em streaming (SSE: `token`, `done`, `error`) |
| `GET /api/assistant/status` | Ollama no ar? modelo baixado? ocupado? |
| `GET /api/assistant/context?deviceId` | o texto exato que o modelo recebe |
| `GET /api/security?hours` | modo da assinatura, sensores com chave, estado do IDS, resumo e últimos eventos |
| `GET /api/system?hours` | saúde do sistema pela sentinela (cada métrica, faixa normal, previsão) e alertas |
| `GET /api/metrics` | métricas Prometheus (só dentro da rede do Docker; o nginx bloqueia de fora) |

Eventos Socket.IO: `reading`, `score`, `alert`, `device`, `inference`, `security`, `ids`, `sentinel`, `ops`.

### Estrutura

```
firmware/    ESP32-C3 (Arduino/PlatformIO): BME280 -> MQTT assinado (HMAC), reconexão, Last Will
ml/          features, gerador sintético, treino + export LiteRT int8, retreino semanal, inferência, IDS, sentinela, simuladores
backend/     NestJS: ingestão MQTT, SQLite (node:sqlite), REST, Socket.IO, métricas, rate limit, assistente (Ollama)
dashboard/   React + Vite + uPlot (canvas), PWA, layout para 800x480; nginx com proteção L7
observability/  Prometheus (coleta + alertas), Alertmanager (rotas) e Grafana (painel provisionado)
mosquitto/   broker aberto (teste) e seguro (senha + ACL por usuário)
scripts/     setup do Pi, quiosque, início automático, segurança do MQTT, Telegram, atualização
```

## Segurança

Três camadas, todas rodando no próprio Pi:

| Camada | O que impede |
|---|---|
| **Broker com senha e ACL** (`mosquitto.secure.conf`) | conexão sem senha; um sensor publicar como outro (`sala` só escreve em `envmon/sala/...`); alguém publicar direto no tópico que a IA lê |
| **Mensagens assinadas** (HMAC-SHA256 no ESP32, verificação no backend) | leitura forjada ou alterada no caminho; **replay** de uma leitura antiga gravada da rede (contador `boot` na flash + `seq`, que só pode crescer) |
| **IDS com IA** (serviço `ids`) | força bruta de senha, tempestade de conexões, sensor inundando o broker, cliente ou IP nunca vistos e qualquer minuto de tráfego fora do padrão aprendido |

Só leituras aprovadas vão para o banco e para a IA (`envmon/<id>/verified`). Cada evento aparece na aba **Segurança** do painel, no Telegram (`/seguranca` mostra o resumo de 24 h) e no Grafana.

<p align="center"><img src="docs/seguranca-pi7.png" width="560" alt="Aba Segurança na tela de 7 polegadas, depois de um teste de ataques"></p>

### Ativar

```bash
bash scripts/setup-mqtt-security.sh sala quarto      # os DEVICE_ID dos seus sensores
```

O script gera senhas e chaves aleatórias (em `secrets/` e no `.env`, fora do git), cria o arquivo de senhas do broker com hash, reinicia os serviços e imprime as linhas do `config.h` de cada sensor (`MQTT_USER`, `MQTT_PASSWORD`, `DEVICE_KEY`). Grave o firmware de novo com elas.

- **Transição sem perder dados:** `--monitor` aceita leituras sem assinatura enquanto você atualiza os sensores, mas registra e avisa cada uma. Depois rode de novo sem `--monitor`.
- **Sensor novo:** rode o script com a lista completa; chaves já criadas são mantidas.
- **Chave vazou ou trocou a placa:** `--rotate sala` gera chave e senha novas (o contador recomeça).

### Como o IDS funciona

Ele lê o log do Mosquitto e o tráfego `envmon/#` e resume cada minuto em 11 atributos: tentativas de conexão, senhas erradas, IPs, leituras por sensor, tamanho médio, leituras rejeitadas, tópicos estranhos, clientes conectados... Na primeira vez ele passa **24 h aprendendo** o tráfego normal da sua casa (`IDS_LEARN_HOURS`). Depois disso:

- **Regras** disparam na hora para ataques conhecidos (≥ 5 senhas erradas/min do mesmo IP, ≥ 20 conexões/min, sensor acima de 3× a taxa esperada, cliente ou IP novos).
- Um **Isolation Forest** (implementado em numpy, sem dependência extra e sem `pickle`) pontua cada minuto, mais uma verificação de "acima do maior valor já visto". Dois minutos seguidos fora do padrão = alerta, com os atributos que mais pesaram. Ele retreina sozinho uma vez por dia com a última semana limpa.

Em 7 dias simulados de tráfego normal (Wi-Fi caindo e voltando, contêineres reiniciados): **0 falsos alarmes**.

### Testar atacando o próprio sistema

```bash
docker compose run --rm ids python attack_sim.py brute --mqtt mqtt://mosquitto:1883
source .env && docker compose run --rm ids python attack_sim.py spoof --mqtt mqtt://mosquitto:1883 --user simulator --password "$MQTT_SIMULATOR_PASSWORD"
```

Ataques disponíveis: `brute`, `storm`, `spoof`, `replay`, `flood`, `newclient` (`python attack_sim.py -h`). Testado contra o Mosquitto 2.0.18 em modo seguro: todos detectados e nenhuma leitura falsa gravada.

Não exponha as portas 80 e 1883 para a internet: a assinatura protege a integridade, mas o MQTT trafega sem TLS (dentro de casa, a ameaça real é outro aparelho na mesma rede).

## Próximos passos

**Feito**

- [x] Notificação no Telegram quando abrir um incidente, com a explicação da IA e os comandos `/status`, `/incidentes` e `/pergunte`
- [x] Alertmanager para enviar os alertas do Prometheus ao Telegram
- [x] Assistente com modelo de linguagem local (Ollama) e auditoria de lentidão
- [x] Observabilidade da camada 7: métricas, logs estruturados, `X-Request-Id`, limite de taxa, Prometheus e Grafana
- [x] Testes automatizados (78), CI no GitHub Actions e imagens ARM64 no GitHub Container Registry
- [x] Correções de segurança apontadas pelo SonarCloud (cadeia de suprimentos, contêineres sem root, *path traversal*)
- [x] Retreino automático semanal no próprio Pi, com validação antes de trocar o modelo
- [x] Mensagens assinadas (HMAC-SHA256 + anti-replay) e broker com senha e permissões por sensor
- [x] IDS do tráfego MQTT no Pi: regras + Isolation Forest, alertas no painel, Telegram e Grafana
- [x] Início automático ao ligar o Pi (systemd)
- [x] Observabilidade com IA: sentinela que aprende o normal do Pi e dos serviços, prevê problemas e explica desvios
- [x] TinyML no ESP32-C3: o mesmo modelo int8 do Pi rodando no sensor, com teste de paridade
- [x] Painel com uPlot (canvas): pacote 52 % menor que com Recharts
- [x] Aprendizado contínuo no IDS e na sentinela (desvio estável vira o novo normal)

**Pendente**

- [ ] Mais sensores: CO₂ (SCD40), material particulado (PMS5003)
- [ ] Rastreamento com OpenTelemetry (backend → IA via MQTT)

## Licença

[MIT](LICENSE)
