# Serviço de inferência (LiteRT) — imagem multi-arquitetura, roda no Pi 5 (arm64)
FROM python:3.12-slim-bookworm
WORKDIR /app
ENV PYTHONUNBUFFERED=1
COPY requirements.lock .
# Versões travadas com hash, só wheels pré-compiladas (nenhum script de instalação roda)
RUN pip install --no-cache-dir --require-hashes --only-binary :all: -r requirements.lock
COPY envmon_ml ./envmon_ml
COPY service.py simulate.py ./
COPY models ./models
USER nobody
CMD ["python", "service.py"]
