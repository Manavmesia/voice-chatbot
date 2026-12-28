import os
from pathlib import Path
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(dotenv_path=BASE_DIR / ".env")

# ── Storage ────────────────────────────────────────────────────────────────────
# A relative DATA_DIR is relative to backend/, not to wherever the server was started.
DATA_DIR = BASE_DIR / os.getenv("DATA_DIR", "data")
DOCUMENTS_DIR = DATA_DIR / "documents"
CHROMA_DIR = DATA_DIR / "chroma"

DOCUMENTS_DIR.mkdir(parents=True, exist_ok=True)
CHROMA_DIR.mkdir(parents=True, exist_ok=True)

# ── Groq AI ────────────────────────────────────────────────────────────────────
GROQ_API_KEY = os.getenv("GROQ_API_KEY", "")
GROQ_MODEL = os.getenv("GROQ_MODEL", "qwen/qwen3.8-27b")

# ── TTS ────────────────────────────────────────────────────────────────────────
TTS_RATE = os.getenv("TTS_RATE", "-10%")
# Give up on a sentence rather than stall the whole reply.
TTS_TIMEOUT_SECONDS = 20

# ── Server ─────────────────────────────────────────────────────────────────────
# Longest question accepted over the WebSocket.
MAX_QUERY_CHARS = 4000
# Each question costs model requests, so cap how fast one connection can ask.
MAX_QUESTIONS_PER_MINUTE = 20
MAX_FILES_PER_UPLOAD = 20
# About 16 million characters of text; larger documents take minutes to embed.
MAX_CHUNKS_PER_PDF = 20_000

# Comma-separated list of allowed CORS origins.
# Example: ALLOWED_ORIGINS=https://app.yourdomain.com,https://yourdomain.com
# Defaults to localhost only for local development.
ALLOWED_ORIGINS: list[str] = [
    o.strip()
    for o in os.getenv("ALLOWED_ORIGINS", "http://localhost:3000").split(",")
    if o.strip()
]

# Maximum PDF upload size in megabytes.
try:
    MAX_UPLOAD_MB: int = max(1, int(os.getenv("MAX_UPLOAD_MB", "50")))
except ValueError:
    MAX_UPLOAD_MB = 50


def validate_config() -> list[str]:
    """Returns a list of configuration error messages, empty if all is well."""
    errors = []
    if not GROQ_API_KEY or GROQ_API_KEY == "your_groq_api_key_here":
        errors.append("GROQ_API_KEY is not set or is still using the placeholder value.")
    return errors
