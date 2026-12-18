# Inferência (LiteRT), IDS e simuladores — imagem multi-arquitetura, roda no Pi 5 (arm64)
FROM python:3.12-slim-bookworm
WORKDIR /app
ENV PYTHONUNBUFFERED=1
COPY requirements.lock .
# Versões travadas com hash, só wheels pré-compiladas (nenhum script de instalação roda)
RUN pip install --no-cache-dir --require-hashes --only-binary :all: -r requirements.lock
COPY envmon_ml ./envmon_ml
COPY service.py simulate.py ids.py attack_sim.py sentinel.py export_firmware.py ./
COPY models ./models
# /state: volume do IDS (histórico do tráfego); precisa ser gravável pelo usuário sem privilégios
RUN mkdir -p /state && chown nobody:nogroup /state
USER nobody
CMD ["python", "service.py"]
