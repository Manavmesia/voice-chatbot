import asyncio
import base64
import json
import logging
import time
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, List
from urllib.parse import urlsplit

from app import config
from app.memory import MemoryManager
from app.rag import RAGEngine, error_message
from app.speech import EdgeTTS, SentenceBuffer
from fastapi import FastAPI, File, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logging.getLogger("httpx").setLevel(logging.WARNING)
log = logging.getLogger("app")

# ---------------------------------------------------------------------------
# Application lifespan (replaces deprecated @app.on_event)
# ---------------------------------------------------------------------------

@asynccontextmanager
async def lifespan(app: FastAPI):
    """Validate configuration on startup; clean up on shutdown."""
    log.info("Starting Speech-to-Speech AI Chatbot backend")
    for error in config.validate_config():
        log.warning("Configuration error, answers will fail: %s", error)
    yield
    log.info("Shutting down")


app = FastAPI(title="Antigravity Speech AI", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=config.ALLOWED_ORIGINS,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ---------------------------------------------------------------------------
# Cross-site request protection
# ---------------------------------------------------------------------------

LOOPBACK = {"localhost", "127.0.0.1", "::1"}


def origin_allowed(headers) -> bool:
    """
    Stop other websites from using a visitor's browser to reach this server
    (CORS does not cover WebSockets or plain form uploads). Requests without an
    Origin header do not come from a web page and are accepted.
    """
    origin = headers.get("origin")
    if not origin or origin in config.ALLOWED_ORIGINS:
        return True
    source = urlsplit(origin).hostname
    hosts = {
        urlsplit(f"//{value}").hostname
        for value in (headers.get("host"), headers.get("x-forwarded-host"))
        if value
    }
    # Same machine name as the server (any port), or both on this computer.
    return bool(source) and (source in hosts or (source in LOOPBACK and bool(hosts & LOOPBACK)))


@app.middleware("http")
async def reject_cross_site_writes(request, call_next):
    if request.method not in {"GET", "HEAD", "OPTIONS"} and not origin_allowed(request.headers):
        return JSONResponse({"detail": "Origin not allowed."}, status_code=403)
    return await call_next(request)


# Singletons — initialised once at module load.
rag_engine = RAGEngine()
memory_manager = MemoryManager(llm=rag_engine.rewrite_llm)
edge_tts = EdgeTTS()

_TTS_DONE = object()  # Sentinel: tells the TTS worker to exit cleanly.

_documents_lock = asyncio.Lock()  # Upload, delete and reindex must not overlap.
_background_tasks: set = set()  # Keeps fire-and-forget tasks from being garbage-collected.

# ---------------------------------------------------------------------------
# Health check
# ---------------------------------------------------------------------------

@app.get("/health")
async def health():
    """Lightweight liveness probe for load balancers and container orchestrators."""
    return {"status": "ok"}


# ---------------------------------------------------------------------------
# PDF management endpoints
# ---------------------------------------------------------------------------

async def _read_limited(file: UploadFile, max_bytes: int) -> bytes | None:
    """Read an UploadFile in chunks; return None if it exceeds max_bytes."""
    chunks: list[bytes] = []
    total = 0
    chunk_size = 1024 * 1024  # 1 MB
    while True:
        chunk = await file.read(chunk_size)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            return None
        chunks.append(chunk)
    return b"".join(chunks)


@app.post("/api/pdfs/upload")
async def upload_pdfs(files: List[UploadFile] = File(...)):
    if len(files) > config.MAX_FILES_PER_UPLOAD:
        raise HTTPException(status_code=400, detail=f"Upload at most {config.MAX_FILES_PER_UPLOAD} files at a time.")
    max_bytes = config.MAX_UPLOAD_MB * 1024 * 1024
    ingested, failed = [], []

    for file in files:
        raw_name = file.filename or ""
        safe_name = Path(raw_name).name
        if (
            not raw_name
            or raw_name != safe_name
            or safe_name in {".", ".."}
            or safe_name.startswith(".")
            or "/" in raw_name
            or "\\" in raw_name
        ):
            failed.append({"filename": raw_name or "(empty)", "error": "Invalid filename."})
            continue

        if not safe_name.lower().endswith(".pdf"):
            failed.append({"filename": safe_name, "error": "Only PDF files are supported."})
            continue

        content = await _read_limited(file, max_bytes)
        if content is None:
            failed.append({
                "filename": safe_name,
                "error": f"File exceeds the {config.MAX_UPLOAD_MB} MB upload limit.",
            })
            continue
        if len(content) == 0:
            failed.append({"filename": safe_name, "error": "Uploaded PDF file is empty."})
            continue

        async with _documents_lock:
            file_path = config.DOCUMENTS_DIR / safe_name
            backup = await asyncio.to_thread(file_path.read_bytes) if file_path.exists() else None
            try:
                await asyncio.to_thread(file_path.write_bytes, content)
                res = await asyncio.to_thread(rag_engine.ingest_pdf, str(file_path), safe_name)
            except Exception as e:
                log.error("Upload of %s failed: %s", safe_name, e)
                res = {"status": "error", "message": "Could not save or index the file."}

            if res.get("status") == "success":
                log.info("Document uploaded: %s", safe_name)
                ingested.append({
                    "filename": safe_name,
                    "chunks": res.get("chunks_count"),
                    "pages": res.get("pages_count"),
                })
            else:
                if backup is not None:
                    await asyncio.to_thread(file_path.write_bytes, backup)
                else:
                    file_path.unlink(missing_ok=True)
                failed.append({"filename": safe_name, "error": res.get("message")})

    status = "success" if ingested and not failed else ("partial_success" if ingested else "error")
    return {"status": status, "ingested": ingested, "failed": failed}


@app.get("/api/pdfs/list")
async def list_pdfs():
    return await asyncio.to_thread(rag_engine.list_pdfs)


@app.delete("/api/pdfs/delete/{filename}")
async def delete_pdf(filename: str):
    if not rag_engine._is_safe_filename(filename):
        raise HTTPException(status_code=400, detail="Invalid filename.")
    async with _documents_lock:
        deleted = await asyncio.to_thread(rag_engine.delete_pdf, filename)
    if not deleted:
        raise HTTPException(status_code=404, detail="File not found.")
    log.info("Document deleted: %s", filename)
    return {"status": "success", "message": f"Successfully deleted {filename}"}


@app.post("/api/pdfs/reindex")
async def reindex_pdfs():
    async with _documents_lock:
        result = await asyncio.to_thread(rag_engine.reindex_all)
    log.info("Documents reindexed: %d ok, %d failed", len(result["ingested"]), len(result["errors"]))
    return result


# ---------------------------------------------------------------------------
# Session state
# ---------------------------------------------------------------------------

class SessionState:
    """
    Tracks the active pipeline generation. Each pipeline run owns its gen_id
    and only mutates shared state when that ID is still current — preventing
    a finalising old pipeline from corrupting a newly started one.
    """

    def __init__(self):
        self.active_generation_id: Any = None
        self.llm_task: asyncio.Task | None = None
        self.tts_task: asyncio.Task | None = None
        self.is_ai_speaking: bool = False
        self.question_times: deque[float] = deque()

    def allow_question(self) -> bool:
        now = time.monotonic()
        while self.question_times and now - self.question_times[0] > 60:
            self.question_times.popleft()
        if len(self.question_times) >= config.MAX_QUESTIONS_PER_MINUTE:
            return False
        self.question_times.append(now)
        return True

    def cancel_active(self, reason: str = "new query") -> tuple:
        """Cancel active tasks. Returns (llm_task, tts_task) so the caller can await them."""
        llm, tts = self.llm_task, self.tts_task
        for task, label in ((llm, "LLM"), (tts, "TTS")):
            if task and not task.done():
                task.cancel()
                log.debug("%s task cancelled (%s)", label, reason)
        self.llm_task = self.tts_task = None
        return llm, tts


# ---------------------------------------------------------------------------
# TTS worker
# ---------------------------------------------------------------------------

async def tts_worker(
    queue: asyncio.Queue,
    websocket: WebSocket,
    state: SessionState,
    gen_id: Any,
    language_code: str,
):
    """
    Synthesises sentences from the queue and sends complete MP3 audio chunks.

    Each audio-chunk message contains a full decodable MP3 (partial frames
    cause Web Audio API EncodingError, so we never send raw streaming frames).

    Performance: sentence N+1 is synthesised concurrently while sentence N is
    in flight to the client, hiding the Edge TTS round-trip behind network I/O.
    """
    spoken = 0

    def active() -> bool:
        return state.is_ai_speaking and state.active_generation_id == gen_id

    async def synthesize(sentence: str) -> bytes:
        return await edge_tts.synthesize_sentence_async(sentence, language_code=language_code)

    # The next queue item, already taken off the queue, with its synthesis
    # running so it overlaps the send of the current sentence. Items are held
    # here and never re-queued, which would change the spoken order.
    upcoming: tuple[Any, asyncio.Task[bytes] | None] | None = None

    try:
        while True:
            if upcoming is not None:
                (item, task), upcoming = upcoming, None
            else:
                item, task = await queue.get(), None

            if item is _TTS_DONE:
                break

            if not active():
                break

            audio = await task if task else b""
            if not audio and active():
                # First sentence, or the prefetch returned nothing: synthesise now.
                audio = await synthesize(item)

            if not queue.empty():
                nxt = queue.get_nowait()
                upcoming = (nxt, None if nxt is _TTS_DONE else asyncio.create_task(synthesize(nxt)))

            if audio and active():
                await websocket.send_json({
                    "type": "audio-chunk",
                    "audio": base64.b64encode(audio).decode(),
                    "generationId": gen_id,
                })
                spoken += 1
                log.debug("gen=%s sent audio #%d (%d bytes)", gen_id, spoken, len(audio))
            elif not audio:
                log.warning("gen=%s no audio for a %d character sentence", gen_id, len(item))

        log.info("gen=%s spoke %d sentence(s)", gen_id, spoken)

    finally:
        if upcoming and upcoming[1] and not upcoming[1].done():
            upcoming[1].cancel()


# ---------------------------------------------------------------------------
# Response pipeline
# ---------------------------------------------------------------------------

async def run_response_pipeline(
    text: str,
    session_id: str,
    websocket: WebSocket,
    state: SessionState,
    gen_id: Any,
):
    """
    Language detection → RAG retrieval → LLM streaming →
    sentence buffering → TTS synthesis → audio streaming.

    All state mutations are guarded by gen_id: a finalising old pipeline
    cannot corrupt a newly started one.
    """
    started = time.monotonic()
    state.active_generation_id = gen_id
    state.is_ai_speaking = True

    queue: asyncio.Queue = asyncio.Queue()
    session = memory_manager.get_session(session_id)
    history = session.get_messages()
    summary = session.get_summary()

    full_response = ""
    buf = SentenceBuffer()
    lang_code = "en"
    tts_task: asyncio.Task | None = None
    tts_started = False

    remembered = False

    def active() -> bool:
        return state.is_ai_speaking and state.active_generation_id == gen_id

    def remember() -> None:
        """Save the turn once, including an interrupted one, so follow-ups keep context."""
        nonlocal remembered
        if remembered:
            return
        remembered = True
        session.add_message("user", text)
        if full_response.strip():
            session.add_message("assistant", full_response)

    def start_tts(lc: str) -> None:
        nonlocal tts_task, tts_started
        tts_task = asyncio.create_task(tts_worker(queue, websocket, state, gen_id, lc))
        state.tts_task = tts_task
        tts_started = True

    try:
        async for event in rag_engine.stream_query(text, history, summary=summary):
            if not active():
                break

            if event["type"] == "language":
                lang_code = event.get("language_code", "en")
                lang_name = event.get("language_name", "English")
                await websocket.send_json({
                    "type": "language-detected",
                    "language_name": lang_name,
                    "language_code": lang_code,
                    "generationId": gen_id,
                })
                if not tts_started:
                    start_tts(lang_code)

            elif event["type"] == "text":
                if not tts_started:
                    start_tts(lang_code)
                chunk = event["content"]
                full_response += chunk
                await websocket.send_json({"type": "llm-chunk", "text": chunk, "generationId": gen_id})
                for sentence in buf.add_text(chunk):
                    await queue.put(sentence)

            elif event["type"] == "error":
                err_msg = event.get("message", "Unknown pipeline error.")
                await websocket.send_json({"type": "error", "message": err_msg, "generationId": gen_id})
                if tts_task and not tts_task.done():
                    tts_task.cancel()
                return

        if not active():
            remember()
            return

        if not full_response.strip():
            await websocket.send_json({
                "type": "error",
                "message": "The model returned an empty response. Please try again.",
                "generationId": gen_id,
            })
            return

        for sentence in buf.flush():
            await queue.put(sentence)

        if tts_task:
            await queue.put(_TTS_DONE)
            # Await the worker itself, so a worker that fails cannot hang the pipeline.
            await tts_task

        remember()
        if active():
            sum_task = asyncio.create_task(session.summarize_if_needed())
            sum_task.add_done_callback(
                lambda t: log.error("Summarization failed: %s", t.exception()) if not t.cancelled() and t.exception() else None
            )
            _background_tasks.add(sum_task)
            sum_task.add_done_callback(_background_tasks.discard)
            await websocket.send_json({"type": "response-complete", "generationId": gen_id})
            log.info("gen=%s answered in %.1fs (%d chars, %s)", gen_id, time.monotonic() - started, len(full_response), lang_code)

    except asyncio.CancelledError:
        log.info("gen=%s interrupted", gen_id)
        remember()
        raise
    except Exception as e:
        log.exception("gen=%s failed", gen_id)
        try:
            await websocket.send_json({
                "type": "error",
                "message": error_message(e),
                "generationId": gen_id,
            })
        except Exception:
            pass
    finally:
        if tts_task and not tts_task.done():
            tts_task.cancel()
            try:
                await tts_task
            except asyncio.CancelledError:
                pass
        if state.active_generation_id == gen_id:
            state.is_ai_speaking = False


# ---------------------------------------------------------------------------
# WebSocket endpoint
# ---------------------------------------------------------------------------

@app.websocket("/ws/chat/{session_id}")
async def websocket_endpoint(websocket: WebSocket, session_id: str):
    if not origin_allowed(websocket.headers):
        await websocket.close(code=1008)  # Policy violation.
        return
    await websocket.accept()
    log.info("Session %s connected", session_id)
    state = SessionState()
    await websocket.send_json({"type": "connection-status", "status": "ready"})

    try:
        while True:
            message = await websocket.receive_text()
            try:
                data = json.loads(message)
                if not isinstance(data, dict):
                    await websocket.send_json({"type": "error", "message": "Invalid WebSocket payload format."})
                    continue
                msg_type = data.get("type")

                if msg_type == "text-query":
                    text = str(data.get("text", "")).strip()
                    gen_id = data.get("generationId")
                    if not text:
                        continue
                    refusal = None
                    if len(text) > config.MAX_QUERY_CHARS:
                        refusal = f"Question is too long (limit {config.MAX_QUERY_CHARS} characters)."
                    elif not state.allow_question():
                        refusal = "Too many questions in a minute. Please wait a moment."
                    if refusal:
                        await websocket.send_json({"type": "error", "message": refusal, "generationId": gen_id})
                        continue
                    old_llm, old_tts = state.cancel_active("new query")
                    tasks = [t for t in (old_llm, old_tts) if t]
                    if tasks:
                        await asyncio.gather(*tasks, return_exceptions=True)
                    state.llm_task = asyncio.create_task(
                        run_response_pipeline(text, session_id, websocket, state, gen_id)
                    )

                elif msg_type == "interrupt":
                    old_llm, old_tts = state.cancel_active("barge-in")
                    state.active_generation_id = None
                    state.is_ai_speaking = False
                    tasks = [t for t in (old_llm, old_tts) if t]
                    if tasks:
                        await asyncio.gather(*tasks, return_exceptions=True)

                elif msg_type == "clear-memory":
                    old_llm, old_tts = state.cancel_active("clear memory")
                    state.active_generation_id = None
                    state.is_ai_speaking = False
                    tasks = [t for t in (old_llm, old_tts) if t]
                    if tasks:
                        await asyncio.gather(*tasks, return_exceptions=True)
                    memory_manager.clear_session(session_id)
                    await websocket.send_json({
                        "type": "memory-cleared",
                        "message": "Conversation history reset.",
                    })

            except json.JSONDecodeError:
                await websocket.send_json({"type": "error", "message": "Malformed JSON message."})
            except Exception:
                log.exception("Session %s: message handling failed", session_id)

    except WebSocketDisconnect:
        log.info("Session %s disconnected", session_id)
    except Exception as e:
        log.error("Session %s closed with an error: %s", session_id, e)
    finally:
        state.cancel_active("session end")
