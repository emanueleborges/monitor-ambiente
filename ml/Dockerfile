# Serviço de inferência (LiteRT) — imagem multi-arquitetura, roda no Pi 5 (arm64)
FROM python:3.12-slim-bookworm
WORKDIR /app
ENV PYTHONUNBUFFERED=1
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY envmon_ml ./envmon_ml
COPY service.py simulate.py ./
COPY models ./models
USER nobody
CMD ["python", "service.py"]
