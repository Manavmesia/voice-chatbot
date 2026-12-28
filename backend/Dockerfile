FROM python:3.11-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    DATA_DIR=/app/data \
    HF_HOME=/opt/hf

# CPU-only PyTorch: the default Linux build drags in gigabytes of GPU libraries.
COPY requirements.txt constraints.txt ./
RUN pip install --upgrade pip setuptools \
    && pip install torch --index-url https://download.pytorch.org/whl/cpu \
    && pip install -r requirements.txt -c constraints.txt

# Bake the embedding model into the image, so startup needs no download.
RUN python -c "from sentence_transformers import SentenceTransformer; SentenceTransformer('all-MiniLM-L6-v2')"
ENV HF_HUB_OFFLINE=1

# Non-root user; it only needs to write to the data directory.
RUN adduser --disabled-password --gecos "" appuser \
    && mkdir -p /app/data/documents /app/data/chroma \
    && chown -R appuser:appuser /app/data
COPY app/ ./app/
USER appuser

EXPOSE 8000
# One worker: conversation memory lives in the process.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
