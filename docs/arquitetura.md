# Arquitetura do EnvMon AI

Tudo roda **em casa, sem nuvem e sem custo**: dois ESP32-C3 e um Raspberry Pi 5 com Docker. As únicas saídas para a internet são opcionais (Telegram para os avisos e GitHub para as imagens e o CI).

## Visão geral

![Arquitetura do EnvMon AI](arquitetura.png)

O mesmo diagrama, em Mermaid, está no [README](../README.md#arquitetura). Em camadas:

| Camada | Onde roda | Peças | Licença |
|---|---|---|---|
| **Sensor** | ESP32-C3 | BME280, firmware Arduino, **TinyML int8** (mesmo modelo do Pi), assinatura **HMAC-SHA256** + contador | MIT (código do projeto) |
| **Transporte** | Pi | Mosquitto 2 com senha e **ACL por sensor** | EPL/EDL |
| **Integridade** | Pi (backend) | verificação da assinatura e do contador anti-replay; só leituras verificadas seguem para `envmon/<id>/verified` | MIT |
| **IA de anomalias** | Pi | autoencoder **LiteRT int8** (~15 KB), referência "limpa", retreino semanal validado | Apache-2.0 (LiteRT/TensorFlow) |
| **Segurança da rede** | Pi | **IDS**: regras + Isolation Forest sobre o tráfego do broker; aprende o novo normal | MIT |
| **Saúde do sistema** | Pi | **Sentinela**: limites do Pi, previsão de tendência e Isolation Forest sobre 14 métricas | MIT |
| **Assistente** | Pi | Ollama + Qwen 3.5 2B, com os números calculados pelo backend | MIT / Apache-2.0 |
| **Interface** | Pi + tela 7" | React 19 + **uPlot** (canvas), PWA, nginx sem root | MIT |
| **Observabilidade** | Pi (opcional) | Prometheus, Alertmanager, Grafana | Apache-2.0 / AGPL (Grafana, uso local) |
| **Avisos** | nuvem (opcional) | Bot do Telegram (grátis) | — |

## Caminho de uma leitura

```mermaid
sequenceDiagram
  autonumber
  participant E as ESP32-C3
  participant M as Mosquitto
  participant B as Backend
  participant A as IA (Pi)
  participant P as Painel
  E->>E: lê o BME280 e roda o autoencoder int8 (TinyML)
  E->>E: JSON + boot/seq + HMAC-SHA256
  E->>M: envmon/sala/telemetry (usuário "sala", só pode publicar aqui)
  M->>B: telemetry
  B->>B: confere assinatura (tempo constante) e contador
  alt assinatura ou contador inválidos
    B-->>M: envmon/_security/rejected (o IDS conta)
    B-->>P: evento na aba Segurança + Telegram
  else válida
    B->>B: grava no SQLite
    B->>M: envmon/sala/verified
    M->>A: verified
    A->>M: envmon/sala/anomaly (pontuação, limiar, motivo)
    M->>B: anomaly → abre/fecha incidente
    B-->>P: Socket.IO ao vivo (leitura, pontuação, IA do sensor)
  end
```

## Três IAs, três perguntas

| IA | Pergunta que responde | Dados | Modelo | Aprende quando |
|---|---|---|---|---|
| **Anomalias do ambiente** (Pi + sensor) | "O ar desta sala está se comportando de um jeito estranho?" | temperatura, umidade, pressão (1 min + 10 min de referência) | autoencoder denso 105→32→12→32→105, int8 | retreino semanal com os seus dados, validado contra o modelo atual |
| **IDS** | "Alguém está mexendo no broker?" | 11 atributos por minuto (conexões, senhas erradas, taxas, rejeições...) | regras + Isolation Forest (numpy) | 24 h iniciais; retreino diário; **desvio estável por 12 h sem sinal de ataque vira o novo normal** |
| **Sentinela** | "O Pi e os serviços estão saudáveis? Vai faltar algo?" | 14 métricas por minuto (Pi + Prometheus) | limites físicos + reta de tendência + Isolation Forest | 24 h iniciais; retreino diário; **desvio estável por 6 h vira o novo normal** |

### Por que não o river (aprendizado online)?

Testei os modelos online do river (HalfSpaceTrees e OneClassSVM) com os mesmos dados de minuto da sentinela:

- o HalfSpaceTrees deu ao ataque de "API lenta" a mesma pontuação do pior minuto normal (0,932 contra 0,933);
- o OneClassSVM teve 12 falsos alarmes em 4 dias e, com um sensor novo, ficou em alarme 60 de 60 minutos sem se adaptar.

O que faltava de verdade era **adaptação**: um desvio permanente deixava a IA presa em "fora do padrão". Isso foi resolvido no próprio motor (numpy), sem os ~100 MB do scipy na imagem: quando um desvio dura horas sem nenhum sinal de ataque ou de limite físico, os minutos dele entram no treino, o modelo é refeito e chega o aviso "novo padrão aprendido".

### TinyML no ESP32-C3

- `ml/export_firmware.py` lê o `.tflite` int8 do Pi e gera `firmware/include/edge_model.h`: pesos int8 por canal (7,3 KB), escalas, normalização e limiar.
- `firmware/include/edge_detector.h` faz as mesmas contas do `FULLY_CONNECTED` do TFLite, em C++ puro e sem alocação dinâmica (~4 KB de RAM). Foi escrito assim, em vez de usar o TensorFlow Lite Micro, porque o port Arduino do TFLM para o ESP32-C3 (RISC-V) é instável entre versões do núcleo, e um runtime próprio de ~100 linhas compila em qualquer lugar e pode ser testado no PC.
- **Paridade** (teste `test_edge_firmware.py`, roda no CI): em 17.149 janelas com anomalias, a diferença mediana para o LiteRT foi de 0,06 % e a decisão acima/abaixo do limiar coincidiu em 99,99 %.
- O sensor manda `edgeScore`, `edgeAnomaly` e `edgeWorst` dentro da mensagem assinada. O painel mostra "no sensor: normal/anomalia" no cartão da IA. É uma segunda opinião, que continua funcionando mesmo se o Pi estiver ocupado.

Depois de um retreino no Pi, atualize o modelo do sensor:

```bash
docker compose run --rm --user "$(id -u)" -v "$PWD/firmware/include:/out" inference \
  python export_firmware.py --model-dir /models --out /out/edge_model.h
# e grave o firmware de novo (pio run -t upload)
```

## Tópicos MQTT e permissões (modo seguro)

| Usuário | Lê | Escreve |
|---|---|---|
| cada sensor (`sala`, `quarto`...) | — | `envmon/<ele mesmo>/telemetry`, `.../status` |
| `backend` | `envmon/#` | `envmon/+/verified`, `envmon/_security/#` |
| `inference` | `envmon/+/verified` | `envmon/+/anomaly`, `envmon/_inference/status` |
| `ids` | `envmon/#`, `$SYS/#` | `envmon/_ids/#` |
| `sentinel` | — | `envmon/_sentinel/#` |
| `simulator` (demo) | — | `envmon/+/telemetry`, `envmon/+/status` |

## Custo

Zero de licença e zero de nuvem. Tudo é código aberto e roda localmente. O consumo é a energia do Pi (~3 W parado, ~10 W no máximo) e dos ESP32. O LLM é local, então não há cobrança por token.
