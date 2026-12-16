# Voice Chatbot (Speech-to-Speech AI) — Technical Audit & Architecture Documentation

**Document Type:** Technical Audit, Architecture Reference & Production Readiness Report  
**Repository:** `https://github.com/Manavmesia/voice-chatbot.git` (`main` @ `0599f0e` + local environment configuration & edge-case hardening)  
**Audit Date:** December 16, 2026  
**Audited Workspace:** `/Users/kevinbaldha/Desktop/voice-chatbot`  
**Audience:** Engineering Leads, AI/ML Engineers, Project Managers, Security Reviewers, and Business Stakeholders  

> [!IMPORTANT]
> **Evidence & Workspace Baseline:** This report documents the POC **as it exists in the audited workspace today**, based strictly on source code inspection, dependency manifests, and executed verification tests. Components that require an active Groq API key, an interactive browser with audio hardware, or Docker execution are explicitly marked as **Blocked** or **Not Verified**.

---

## Executive Summary

**Speech-to-Speech AI ChatBot** (branded in the UI and manifests as **Antigravity Speech AI**) is a full-stack proof of concept (POC) combining a **Next.js 16 / React 19** frontend with a **FastAPI** WebSocket/REST backend to deliver real-time, document-grounded voice and text Q&A over user-uploaded PDFs.

### Key Findings at a Glance

| Dimension | Current State | Evidence / Notes |
|---|---|---|
| **Core Infrastructure** | **Working (Local Dev)** | FastAPI (`127.0.0.1:8001`) and Next.js (`localhost:3000`) run locally; `/health`, CORS, and Next.js `/api/*` proxy verified. |
| **PDF Ingestion & Vector Search** | **Working** | PyMuPDF extraction, `all-MiniLM-L6-v2` embeddings, ChromaDB persistence, re-indexing, and deletion verified end-to-end. |
| **Streaming TTS & Buffering** | **Working** | `SentenceBuffer` and live Microsoft Edge TTS (`edge-tts`) synthesis verified (`17,136` bytes MP3 returned for English sample). |
| **WebSocket Orchestration** | **Mechanically Working** | Connection handshake, `clear-memory`, `interrupt`, malformed-JSON handling, and generation-guarded streaming verified. |
| **Groq LLM RAG Pipeline** | **Blocked (Config)** | `GROQ_API_KEY` in `backend/.env` is a placeholder; live LLM language detection, query rewriting, and grounded answers return HTTP `401`. |
| **Browser STT & Web Audio Playback** | **Not Verified** | Browser `SpeechRecognition`, microphone permissions, and `AudioContext` playback require an interactive browser with mic/speaker hardware. |
| **Docker Packaging** | **Broken (`frontend`)** | `frontend/Dockerfile` executes `COPY --from=builder /app/public ./public`, but no `frontend/public` directory exists in the repository. |
| **Automated Test Suite** | **Absent in Repo** | Zero automated unit/integration test files exist in the repository; all runtime evidence comes from manual verification during this audit. |

---

## 1. Project Overview

### 1.1 Introduction
The **Voice Chatbot** POC is a Retrieval-Augmented Generation (RAG) conversational assistant designed to answer user questions strictly from uploaded PDF documents, supporting both **voice** (continuous speech-to-text input and streaming text-to-speech audio output) and **manual text chat** over a persistent WebSocket session.

### 1.2 Purpose & Objectives
The project aims to demonstrate a zero-cost/low-cost local-plus-cloud voice assistant architecture with:
1. **Strict Document Grounding:** Constrain LLM responses to facts retrieved from user-uploaded PDFs rather than general pre-training knowledge.
2. **Low-Latency Voice Streaming:** Pipeline LLM token streaming directly into a sentence buffer and asynchronous Edge TTS synthesis so audio chunks begin playing before the full answer finishes generating.
3. **Barge-In Interruption:** Allow the user to speak or submit a new query while the assistant is speaking, cancelling in-flight backend LLM/TTS tasks and stopping client Web Audio playback immediately.
4. **Multilingual Support:** Detect query language, translate/rewrite queries into English for vector search against English/multilingual embeddings, and synthesize spoken answers in a language-matched neural voice.

### 1.3 Problem Statement
Standard text-based PDF chatbots require manual typing and reading, while naive voice bots suffer from high turn-around latency (waiting for full LLM completion before generating audio), audio overlap during interruptions, hallucinated answers outside source documents, and stale cross-turn context.

### 1.4 Proposed Solution (Implemented Design)
- **Browser-Side STT & Playback:** Offloads speech recognition (`SpeechRecognition` / `webkitSpeechRecognition`) and MP3 decoding/scheduling (`AudioContext` + `AnalyserNode`) to the browser, avoiding server-side ASR/audio-input infrastructure.
- **Local RAG Indexing:** Parses PDFs with PyMuPDF (`fitz`), chunks text (`800` chars / `150` overlap), embeds locally via HuggingFace `sentence-transformers/all-MiniLM-L6-v2`, and stores vectors in local ChromaDB.
- **Cloud LLM & Cloud TTS:** Uses Groq (`llama-3.3-70b-versatile`) via `langchain-groq` for language detection, query rewriting, and streamed answer generation, paired with `edge-tts` for streaming MP3 synthesis.
- **Generation-ID Concurrency Control:** Tags every query with a monotonic `generationId` shared between browser and server so superseded or interrupted streams cannot corrupt active UI state or audio queues.

### 1.5 Expected Outcomes
- Sub-second perceived response start (first sentence TTS playback) once Groq API credentials are supplied (latency **Not Verified** without live Groq key).
- Accurate, citation-free conversational answers grounded in uploaded PDFs across multiple languages.
- Responsive barge-in interruption and visual feedback via a real-time HTML5 `<canvas>` orb visualizer.

---

## 2. Use Cases

### 2.1 Primary Use Cases
1. **Hands-Free Document Q&A:** Engineers, students, or analysts querying technical manuals, specifications, or study PDFs by voice while working.
2. **Multilingual Knowledge Retrieval:** Users asking questions in supported languages (e.g., Hindi, Gujarati, German, Spanish) about uploaded PDFs and receiving both formatted text and spoken audio in the detected language *(note: voice STT is currently constrained to `en-US` in the frontend; see Section 9)*.
3. **Interactive Technical Tutoring:** Rendering structured explanations containing headings, bullet lists, inline code, and copyable fenced code blocks (`FormattedMessage.tsx`) while speaking only the prose and skipping code fences.

### 2.2 Secondary Use Cases
1. **Text-Only Document Assistant:** Using the manual text input box when microphone permissions or browser `SpeechRecognition` (e.g., Firefox) are unavailable.
2. **Dynamic Knowledge Base Maintenance:** Drag-and-drop uploading, replacing, deleting, and full re-indexing of PDF collections via the sidebar UI.

### 2.3 Target Users & Business Benefits
- **Target Users:** Internal teams querying SOPs/policies, developers reading technical docs, educators/learners, and prototype product teams evaluating voice-enabled RAG.
- **Potential Business Benefits (Projected, Not Measured):** Reduced time spent searching dense PDFs, hands-free accessibility, minimal inference cost (local embeddings + free/low-cost Groq tier + `edge-tts`), and clean separation of frontend/backend for future deployment.

---

## 3. Features & Functionality

### 3.1 Feature Inventory

| Feature | Status | Implementation Summary | Source Location |
|---|---|---|---|
| **PDF Upload (Single/Multi, Drag & Drop)** | **Working** | Accepts `.pdf`, enforces size (`MAX_UPLOAD_MB=50`), checks non-empty & safe filename, extracts text via PyMuPDF, stores chunks in ChromaDB. | `backend/app/main.py`, `backend/app/rag.py`, `frontend/src/app/page.tsx` |
| **PDF List, Delete & Re-index All** | **Working** | Lists PDFs with byte size and Chroma chunk count; deletes disk file + vectors; clears and rebuilds Chroma collection from disk PDFs. | `backend/app/main.py`, `backend/app/rag.py` |
| **Local Semantic Vector Search** | **Working** | Embeds queries with `all-MiniLM-L6-v2` and retrieves top `k=4` chunks from ChromaDB. | `backend/app/rag.py` |
| **Streaming Sentence Buffering** | **Working** | Splits streaming text into speakable sentences, skips decimals/abbreviations/ellipses/code blocks, supports multilingual terminators (`।`, `。`, `？`, `！`). | `backend/app/speech.py` |
| **Multilingual Edge TTS Synthesis** | **Working** | Maps 20 ISO 639-1 codes to Edge neural voices, strips markdown/code blocks, streams MP3 bytes as base64 WebSocket frames. | `backend/app/speech.py`, `backend/app/main.py` |
| **WebSocket Real-Time Session & Barge-In** | **Working (Mechanics)** | Manages per-session `SessionState`, `generationId` superseding, `interrupt` cancellation, malformed payload errors, and `clear-memory`. | `backend/app/main.py` |
| **Markdown Code & Rich Text Rendering** | **Working (Static Check)** | Parses headings, bullets, numbered lists, dividers, inline code/bold/italic, and fenced code blocks with Copy button. | `frontend/src/app/components/FormattedMessage.tsx` |
| **Groq Language Detection** | **Blocked (API Key)** | Prompts `llama-3.3-70b-versatile` for `LanguageName|xx` format; falls back to `("English", "en")` on error. | `backend/app/rag.py` |
| **Groq Query Rewriting (Coreference/Translation)** | **Blocked (API Key)** | Rewrites follow-up questions using last 6 turns into standalone English search queries; falls back to original question on error. | `backend/app/rag.py` |
| **Groq Grounded Streaming Answer Generation** | **Blocked (API Key)** | Streams response from `ChatGroq` conditioned on retrieved context and top/bottom language anchoring rules. | `backend/app/rag.py` |
| **Conversation Memory & Summarization** | **Partially Implemented** | Stores turn history and truncates >14 messages keeping latest 6; `summarize_if_needed()` populates `self.summary`, **but `self.summary` is never read by `rag.py` or `get_messages()`**. | `backend/app/memory.py` |
| **Browser Speech-to-Text (Web Speech API)** | **Partially Implemented / Not Verified** | Continuous `SpeechRecognition` with interim transcripts and auto-restart; **hardcoded `rec.lang = 'en-US'`**, limiting non-English voice input. | `frontend/src/app/page.tsx` |
| **Gapless Web Audio Playback & Canvas Orb** | **Not Verified (Browser)** | Decodes base64 MP3 chunks via `AudioContext`, schedules sequential playback, exposes FFT bins via `AnalyserNode` to a 5-state `<canvas>` orb. | `frontend/src/app/hooks/useAudioPlayer.ts`, `frontend/src/app/page.tsx` |
| **Docker Compose Deployment** | **Broken (`frontend`)** | `docker-compose.yml` defines `backend` + `frontend`; `frontend/Dockerfile` fails because `frontend/public` is missing; `docker-compose.yml` also instructs copying non-existent `frontend/.env.example`. | `docker-compose.yml`, `frontend/Dockerfile` |
| **Authentication, Multi-Tenant Isolation, Tests** | **Not Implemented** | Single shared Chroma collection, no user auth, no rate limiting, no automated test suite. | Codebase-wide |

---

## 4. Technical Architecture

### 4.1 System Overview
The system follows a **two-tier client-server architecture** where the Next.js server handles UI serving and `/api/*` HTTP reverse-proxying, while browser clients open a **direct WebSocket** to the FastAPI backend for full-duplex streaming.

```mermaid
flowchart TD
    User["User (Browser: Chrome/Edge/Safari)"]
    STT["Web Speech API (SpeechRecognition, en-US)"]
    Audio["Web Audio API (useAudioPlayer + AnalyserNode)"]
    Canvas["HTML5 Canvas Visualizer (5 States)"]

    Next["Next.js 16 Frontend (:3000)"]
    Proxy["Next.js Rewrites (/api/* -> BACKEND_URL)"]

    FastAPI["FastAPI + Uvicorn (:8001 local / :8000 Docker)"]
    REST["REST Endpoints (/health, /api/pdfs/*)"]
    WS["WebSocket (/ws/chat/{session_id})"]
    State["SessionState & MemoryManager (In-Memory)"]
    RAG["RAGEngine (PyMuPDF + HuggingFace + Chroma)"]
    Speech["SentenceBuffer + EdgeTTS"]

    Chroma[("ChromaDB (backend/data/chroma)")]
    Docs[("PDF Files (backend/data/documents)")]
    Groq["Groq Cloud API (llama-3.3-70b-versatile)"]
    EdgeAPI["Microsoft Edge TTS Service"]

    User <--> STT
    User <-- MP3 Audio --> Audio
    Audio --> Canvas
    User <--> Next
    Next --> Proxy
    Proxy --> REST
    User <-- Direct WebSocket (NEXT_PUBLIC_WS_BASE) --> WS

    REST --> RAG
    RAG <--> Docs
    RAG <--> Chroma

    WS <--> State
    WS --> RAG
    RAG <--> Groq
    WS --> Speech
    Speech <--> EdgeAPI
    Speech --> WS
```

### 4.2 Component Responsibilities
1. **Frontend (`frontend/src/app/`):**
   - `page.tsx`: Main client component (`978`+ lines) managing PDF drag-and-drop/upload/delete/reindex, WebSocket lifecycle, speech recognition lifecycle, barge-in triggers, manual text submit, transcript state, and the `<canvas>` waveform orb.
   - `hooks/useAudioPlayer.ts`: Wraps Web Audio API `AudioContext`, `decodeAudioData`, gapless `nextStartTimeRef` scheduling, epoch-guarded `stopPlayback()` cancellation, and frequency bin extraction.
   - `components/FormattedMessage.tsx`: Custom Markdown block/inline parser (`code`, `heading`, `bullet`, `numbered`, `divider`, `paragraph` with `"Label: value"` highlighting) + clipboard copy button.
   - `next.config.ts`: Enables `output: "standalone"` and defines server-side rewrites for `/api/:path*` and `/ws/:path*` to `BACKEND_URL` (note: browser WebSocket connects directly to `NEXT_PUBLIC_WS_BASE`, bypassing `/ws/:path*`).

2. **Backend (`backend/app/`):**
   - `config.py`: Loads `backend/.env`, sets `DATA_DIR`, `DOCUMENTS_DIR`, `CHROMA_DIR`, `GROQ_API_KEY`, `GROQ_MODEL`, `TTS_VOICE`, `TTS_RATE`, `ALLOWED_ORIGINS`, `MAX_UPLOAD_MB`, and `validate_config()`.
   - `main.py`: Initializes singletons (`rag_engine`, `memory_manager`, `edge_tts`) at module import time; serves REST endpoints and `/ws/chat/{session_id}` pipeline orchestration (`run_response_pipeline` + `tts_worker`).
   - `rag.py`: Manages PDF ingestion (`fitz`), text splitting, ChromaDB persistence, language detection, query rewriting, similarity search, and `ChatGroq` token streaming.
   - `speech.py`: Implements `SentenceBuffer` for low-latency prose-only sentence extraction and `EdgeTTS` for async MP3 synthesis.
   - `memory.py`: In-memory `MemoryManager` and `SessionMemory` keyed by `session_id`.

### 4.3 End-to-End Query & Barge-In Workflow

```mermaid
sequenceDiagram
    participant B as Browser (UI + AudioPlayer)
    participant W as FastAPI WebSocket (/ws/chat/{id})
    participant R as RAGEngine
    participant G as Groq API
    participant T as EdgeTTS

    B->>W: Connect WebSocket
    W-->>B: {"type": "connection-status", "status": "ready"}
    B->>W: {"type": "text-query", "text": "...", "generationId": 1}
    W->>R: stream_query(text, history)
    R->>G: detect_language(text)
    G-->>R: "English|en"
    W-->>B: {"type": "language-detected", "language_name": "English", "language_code": "en", "generationId": 1}
    R->>G: rewrite_query_for_retrieval(text, history[-6:])
    G-->>R: standalone English query
    R->>R: Chroma similarity_search(k=4)
    R->>G: chat_llm.astream(system_prompt + user_history + question)
    loop Token Streaming
        G-->>R: token chunk
        W-->>B: {"type": "llm-chunk", "text": chunk, "generationId": 1}
        W->>W: SentenceBuffer.add_text(chunk)
        opt Complete speakable sentence
            W->>T: synthesize_sentence_async(sentence, lang_code)
            T-->>W: MP3 bytes
            W-->>B: {"type": "audio-chunk", "audio": base64, "generationId": 1}
        end
    end
    W-->>B: {"type": "response-complete", "generationId": 1}

    Note over B,W: Barge-In Interruption
    B->>B: stopPlayback() (increments epoch)
    B->>W: {"type": "interrupt"}
    W->>W: cancel_active() cancels LLM & TTS tasks
```

### 4.4 API & WebSocket Specification

#### REST API (`backend/app/main.py`)

| Method & Path | Purpose | Request | Response / Status Codes |
|---|---|---|---|
| `GET /health` | Liveness probe | None | `200`: `{"status": "ok"}` |
| `POST /api/pdfs/upload` | Upload & index PDFs | `multipart/form-data` (`files`) | `200`: `{"status": "success"\|"partial_success"\|"error", "ingested": [...], "failed": [...]}` |
| `GET /api/pdfs/list` | List documents & chunk counts | None | `200`: `[{"filename", "size_bytes", "chunks_count", "status"}]` |
| `DELETE /api/pdfs/delete/{filename}` | Delete PDF & vectors | Path `filename` | `200` on success, `400` invalid filename, `404` not found |
| `POST /api/pdfs/reindex` | Rebuild Chroma collection | None | `200`: `{"status": "success"\|"partial_success", "ingested": [...], "errors": [...]}` |

#### WebSocket Protocol (`/ws/chat/{session_id}`)
- **Client → Server:**
  - `{"type": "text-query", "text": string, "generationId": number}`
  - `{"type": "interrupt"}`
  - `{"type": "clear-memory"}`
- **Server → Client:**
  - `{"type": "connection-status", "status": "ready"}`
  - `{"type": "language-detected", "language_name": string, "language_code": string, "generationId": number}`
  - `{"type": "llm-chunk", "text": string, "generationId": number}`
  - `{"type": "audio-chunk", "audio": base64_mp3, "text": string, "generationId": number}`
  - `{"type": "response-complete", "generationId": number}`
  - `{"type": "memory-cleared", "message": string}`
  - `{"type": "error", "message": string, "generationId"?: number}`

---

## 5. Technology Stack

### 5.1 Backend Dependencies (`backend/requirements.txt` & Installed in `backend/venv`)

| Component | Spec (`requirements.txt`) | Installed Version | Purpose |
|---|---|---|---|
| **Python** | 3.11+ (Docker `3.11-slim`) | `3.11.18` (Homebrew) | Runtime language |
| **FastAPI** | `>=0.100.0` | `0.168.1` | REST API & WebSocket server |
| **Uvicorn** | `>=0.22.0` | `0.57.0` | ASGI server |
| **WebSockets** | `>=11.0` | `17.4` | WebSocket protocol transport |
| **ChromaDB** | `>=0.4.0` | `1.5.9` | Local vector database |
| **LangChain** | `>=0.1.0` | `1.7.0` | Prompt/message abstractions & splitters |
| **LangChain Community** | `>=0.0.10` | `0.4.2` | `HuggingFaceEmbeddings`, `Chroma` wrappers (deprecated in favor of standalone packages) |
| **LangChain Groq** | `>=0.1.0` | `1.2.1` | `ChatGroq` LLM client (`groq 1.7.0`) |
| **Sentence Transformers** | `<3.0.0` | `2.7.0` | Local embedding model runner (`torch 2.15.0`) |
| **Transformers** | `<4.41.0` | `4.40.2` | HuggingFace model/tokenizer backend |
| **PyMuPDF (`fitz`)** | `>=1.22.0` | `2.2` | PDF text extraction |
| **Edge TTS** | unpinned | `7.4.2` | Free Microsoft Edge neural TTS streaming |
| **NumPy** | `>=1.22.0,<2.0.0` | `1.26.4` | Numeric compatibility pin |
| **python-dotenv / pydantic-settings** | `>=1.0.0` / `>=2.0.0` | `1.2.4` / `2.16.4` | Env loading & settings support |
| **python-multipart** | unpinned | `0.0.34` | Multipart PDF file upload parsing |

### 5.2 Frontend Dependencies (`frontend/package.json` & Installed in `frontend/node_modules`)

| Component | Spec (`package.json`) | Installed Version | Purpose |
|---|---|---|---|
| **Node.js** | 20+ (Docker `node:20-alpine`) | `26.13.0` (host) | JS runtime & build toolchain |
| **Next.js** | `16.2.7` | `16.2.7` | App Router, dev server, API proxy rewrites |
| **React / React DOM** | `19.2.4` | `19.2.4` | UI rendering |
| **TypeScript** | `^5` | `5.9.3` | Static type checking (`strict: true`) |
| **Tailwind CSS / PostCSS** | `^4` | `4.3.0` | Utility styling |
| **ESLint / eslint-config-next** | `^9` / `16.2.7` | `9.39.4` / `16.2.7` | Linting (`core-web-vitals` + `typescript`) |

---

## 6. AI Implementation

### 6.1 Models Used

| Role | Model / Service | Execution | Configuration |
|---|---|---|---|
| **Chat & Reasoning LLM** | `llama-3.3-70b-versatile` (configurable via `GROQ_MODEL`) | Groq Cloud API | `temperature=0.0`, `streaming=True` (`chat_llm`) |
| **Language Detection & Query Rewrite LLM** | `llama-3.3-70b-versatile` (same `GROQ_MODEL`) | Groq Cloud API | `temperature=0.0`, `streaming=False` (`rewrite_llm`) |
| **Text Embeddings** | `sentence-transformers/all-MiniLM-L6-v2` (`~90.9 MB`) | Local CPU/PyTorch | Default `HuggingFaceEmbeddings` config |
| **Text-to-Speech** | Microsoft Edge Neural Voices (20 mapped languages; default `en-US-EmmaMultilingualNeural`) | Microsoft Edge TTS Cloud | `TTS_RATE="-10%"` |
| **Speech-to-Text** | Browser Web Speech API | Browser Vendor Cloud/OS | `continuous=true`, `interimResults=true`, **`lang='en-US'`** |

### 6.2 RAG & Prompt Engineering Pipeline
1. **Chunking Strategy (`rag.py`):** `RecursiveCharacterTextSplitter(chunk_size=800, chunk_overlap=150)`. Chunks are tagged with `{"source": filename, "page": page_idx + 1, "chunk": chunk_idx}` and deterministic IDs `"{filename}_p{page}_c{chunk}"`.
2. **Stage 1 — Language Detection (`detect_language`):** Few-shot system prompt instructing `LanguageName|xx` output, validated against 36 `VALID_LANG_CODES`, using **only the current question** (deliberately excluding history to avoid cross-turn language bleed).
3. **Stage 2 — Coreference & Translation Rewriting (`rewrite_query_for_retrieval`):** Uses the last `6` messages (`history[-6:]`) to resolve pronouns (`it`, `that`) and translate non-English questions into standalone English queries for vector search.
4. **Stage 3 — Retrieval:** `self.db.similarity_search(english_query, k=4)` over ChromaDB (`collection_name="pdf_chatbot_collection"`).
5. **Stage 4 — Grounded Generation (`stream_query`):**
   - Sandwich language anchoring (`LANGUAGE RULE — NON-NEGOTIABLE` at top + `--- REMINDER: Respond in {lang_name} only. ---` at bottom + `[Respond in {lang_name} ({lang_code}) only]` prefix on final `HumanMessage`).
   - Only **user turns** from `history[-8:]` are passed to `chat_llm` (assistant turns are omitted to prevent wrong-language assistant turns from biasing output).
   - Strict rules: answer ONLY from context, do NOT cite page numbers/filenames, format technical answers as `definition → example → code block → bullet points`.

### 6.3 AI Limitations & Optimization Opportunities
- **Accuracy & Output Quality:** **Not Verified** end-to-end because `GROQ_API_KEY` is unset; retrieval accuracy on synthetic English text was verified (`similarity_search` matched target chunk).
- **Hardcoded STT Language (`en-US`):** In `frontend/src/app/page.tsx`, `rec.lang = 'en-US'` contradicts the backend's 36-language support for voice input.
- **Lost Conversation Summary:** `SessionMemory.summarize_if_needed()` calls `rewrite_llm` after >14 messages and saves `self.summary`, but `stream_query` never injects `self.summary` into prompts.
- **No OCR / Table-Aware Extraction:** `fitz` `get_text()` extracts zero text from scanned/image-only PDFs (returning `"No text extracted from PDF."`).
- **No Hybrid Search / Reranking / Thresholding:** Pure dense cosine search (`k=4`) without a similarity score threshold means irrelevant chunks are still injected into the prompt when off-topic questions are asked.
- **Two Serial Pre-Stream LLM Round-Trips:** `detect_language` and `rewrite_query_for_retrieval` execute sequentially via Groq before `chat_llm.astream` begins, adding 2 extra network/LLM round-trips to time-to-first-token (TTFT).

---

## 7. Current Working Status

### 7.1 Evidence Summary (Observed During Audit)

| Area | Verdict | Observed Evidence |
|---|---|---|
| **Local Backend Startup** | **Working** | `uvicorn app.main:app --port 8001` started cleanly; `/health` returned `200 {"status":"ok"}`. (Port `8000` was occupied by an unrelated local Python PID `4603`.) |
| **Local Frontend & Proxy** | **Working** | `npm run dev` started Next.js `16.2.7` on `http://localhost:3000` (`.env.local` configured); `GET /` returned HTTP `200`; `/api/*` rewrites proxied cleanly to `127.0.0.1:8001`. |
| **TypeScript & ESLint** | **Working** | `npm run check-types` (`tsc --noEmit`) and `npm run lint` (`eslint`) both exited `0` with `0` errors and `0` warnings after local audit fixes. |
| **PDF CRUD & Edge Cases** | **Working** | Verified via Next.js proxy: `.PDF` uppercase + spaces, overwrite chunk cleanup, failed-overwrite backup preservation, traversal/hidden/empty/non-PDF rejection, `partial_success` batch, `reindex`, URL-encoded `delete`, `404` on missing. |
| **ChromaDB Vector Search** | **Working** | Verified `all-MiniLM-L6-v2` + `Chroma.similarity_search` returned exact matching passage. |
| **SentenceBuffer & EdgeTTS** | **Working** | Verified abbreviations (`Dr.`, `e.g.`), decimals (`3.11`), dotted names (`app.py`), ellipsis (`...`), Hindi `।`, code-fence stripping, punctuation filtering, and live English (`17,136` bytes) / Hindi (`28,224` bytes) MP3 synthesis. |
| **WebSocket Pipeline & Guardrails** | **Working (without Groq)** | Verified `connection-status`, `clear-memory`, `interrupt`, malformed JSON error, non-dict payload error, and clean error event on missing `GROQ_API_KEY`. |
| **Live Groq RAG & Language Detect** | **Blocked** | `GROQ_API_KEY` is set to placeholder `your_groq_api_key_here` in `backend/.env`; live Groq calls return `401 invalid_api_key`. |
| **Docker Compose Build** | **Broken (`frontend`)** | `frontend/Dockerfile` line 34 copies `/app/public`, which does not exist in `frontend/`. **Not Executed** (`docker` binary not installed on audit host). |
| **Browser Voice STT / Web Audio UI** | **Not Verified** | Requires interactive browser session with microphone and speaker permissions. |
| **Production `next build`** | **Not Verified** | Not run during audit to avoid mutating `.next/` while `next dev` was serving. |

---

## 8. Testing & Performance

### 8.1 Existing Repository Test Coverage
- **Automated Tests in Repo:** **None** (`0` pytest files, `0` Jest/Vitest/Playwright specs).
- **CI/CD Pipelines:** **None** (no `.github/workflows` or test scripts in `backend/`).

### 8.2 Verification Performed During Audit
All post-fix checks were executed against the running local servers (`http://localhost:3000` and `http://127.0.0.1:8001` / `ws://127.0.0.1:8001`) using custom verification scripts in scratch storage:
- **Static Checks:** `tsc --noEmit` (pass), `eslint` (pass).
- **API & WebSocket Functional Tests:** All PDF CRUD edge cases, `SentenceBuffer` edge cases, `MemoryManager` truncation/clear, live `EdgeTTS` MP3 generation, and WebSocket control/error paths passed.

### 8.3 Resource Utilization & Latency Observations
- **Disk Footprint (Measured):** `backend/venv`: **`1.7 GB`** (primarily PyTorch `2.15.0` + HuggingFace/Chroma dependencies); `frontend/node_modules`: **`453 MB`**; `all-MiniLM-L6-v2` weights: **`90.9 MB`** (cached in `~/.cache/huggingface`); `backend/data`: **`1.9 MB`** (empty Chroma index).
- **Startup Behavior:** `rag_engine = RAGEngine()` runs at module import time (`main.py` line 46), meaning importing `app.main` loads PyTorch + `all-MiniLM-L6-v2` synchronously (~several seconds locally, plus network `HEAD` checks to HuggingFace unless offline mode is configured).
- **Runtime Latency Metrics:** End-to-end TTFT, Groq tokens/sec, and barge-in cancellation latency in milliseconds are **Not Verified** (blocked by missing `GROQ_API_KEY` and headless environment).
- **Key Bottlenecks:**
  1. Synchronous `fitz` + embedding computation inside FastAPI `async def upload_pdfs` and `reindex_pdfs` blocks the asyncio event loop during large PDF uploads, stalling active WebSocket streams!
  2. Sequential `detect_language` + `rewrite_query_for_retrieval` LLM calls before streaming starts.
  3. Unofficial `edge-tts` calls sequential per sentence inside `tts_worker`.

### 8.4 Additional Testing Required
1. Live end-to-end RAG tests with a valid `GROQ_API_KEY` (single-turn, multi-turn coreference, multilingual responses, zero-context refusal).
2. Interactive browser E2E tests (Chrome/Safari) covering `SpeechRecognition`, `AudioContext` gapless decoding, barge-in mid-speech, and drag-and-drop.
3. Load/concurrency tests verifying event-loop blocking during concurrent PDF ingestion + WebSocket streaming.
4. Production Docker Compose build & healthcheck test once `frontend/public` is fixed.

---

## 9. Issues & Limitations

### 9.1 Bugs & Repository Discrepancies
1. **`frontend/Dockerfile` Build Failure:** Line 34 (`COPY --from=builder /app/public ./public`) fails because `frontend/public` does not exist.
2. **Missing `frontend/.env.example`:** Referenced in both `README.md` (line 49) and `docker-compose.yml` (line 7), but missing from the repository.
3. **Missing `run.sh`:** Referenced in `backend/.env.example` (line 19) (`HOST`/`PORT`), but not present.
4. **Unused `SessionMemory.summary` (`memory.py`):** Summarization consumes Groq tokens after 14 messages, yet the resulting `self.summary` is never passed into `rag.py`.
5. **Hardcoded `rec.lang = 'en-US'` (`page.tsx` line 219):** Prevents native non-English voice recognition despite backend multilingual TTS.
6. **Unused Import & Rewrite:** `import shutil` in `backend/app/main.py` (line 4) is unused; `/ws/:path*` rewrite in `frontend/next.config.ts` is unused because `page.tsx` connects directly via `NEXT_PUBLIC_WS_BASE`.
7. **Deprecation Warnings:** `fitz` (`PyMuPDF` warns to `import pymupdf`), `langchain_community.embeddings.HuggingFaceEmbeddings`, and `langchain_community.vectorstores.Chroma` emit deprecation warnings toward LangChain 1.0 removal.

### 9.2 Architectural & Scalability Limitations
- **Single-Worker Lock-In:** `MemoryManager` and `SessionState` live in process RAM (`README.md` explicitly requires `--workers 1`), preventing horizontal scaling and losing all conversation history on restart.
- **Unbounded Session Memory Map:** `MemoryManager.sessions` has no TTL or eviction policy—long-running deployments will leak memory over time.
- **Event-Loop Blocking:** `ingest_pdf`, `reindex_all`, and `similarity_search` run synchronously inside `async` FastAPI routes/generators instead of `asyncio.to_thread(...)` or a background worker queue.
- **Shared Global Vector Store:** All users share one `pdf_chatbot_collection` and one `DATA_DIR/documents` folder; any user can view or delete any other user's PDFs.

### 9.3 Security Concerns
- **No Authentication or Authorization:** All REST endpoints (`/api/pdfs/*`) and WebSocket endpoints (`/ws/chat/{session_id}`) are completely unauthenticated.
- **No Rate Limiting or Quota Guardrails:** Unauthenticated callers can trigger unlimited Groq API calls, `edge-tts` requests, or repeated `POST /api/pdfs/reindex` calls (CPU DoS).
- **Single-Origin / Wildcard Methods CORS:** Dev defaults allow `http://localhost:3000` with `allow_methods=["*"]`; production requires strict `ALLOWED_ORIGINS` and TLS (`https://` / `wss://`, which browsers also mandate for `SpeechRecognition` outside `localhost`).
- **Session Hijacking Risk:** `session_id` is client-generated via `Math.random()` and unauthenticated; anyone guessing a `session_id` can connect or clear its memory.
- **Browser `alert()`/`confirm()` Dialogs:** Blocking native dialogs stall the JS main thread and degrade UX.

---

## 10. Future Enhancements

| Category | Specific Enhancement |
|---|---|
| **AI / ML** | Inject `session.summary` into `rewrite_query_for_retrieval` and `stream_query`; merge language detection + query rewriting into a single structured-output LLM call; add similarity score threshold + cross-encoder reranking; add OCR fallback (e.g., Tesseract/`pypdfium2`) for scanned PDFs; return subtle source/page citations in UI while keeping TTS prose clean. |
| **Voice & Multilingual** | Add UI language selector (or auto-detect fallback) wired to `SpeechRecognition.lang`; add optional server-side Whisper/Groq Whisper STT fallback for Firefox and non-Chrome browsers; replace unofficial `edge-tts` with an SLA-backed TTS provider (Azure Speech, ElevenLabs, or OpenAI TTS) with local caching. |
| **Performance** | Offload `ingest_pdf`, `reindex_all`, and `similarity_search` to `asyncio.to_thread` or a Celery/RQ worker; move `RAGEngine` initialization into FastAPI `lifespan`; stream upload progress via WebSocket/SSE. |
| **Security & Multi-Tenancy** | Add JWT/session auth, per-user/workspace Chroma collections, rate limiting (`slowapi`/API gateway), PDF magic-byte validation (`%PDF-`), and malware scanning for uploads. |
| **UI / UX** | Replace `alert()`/`confirm()` with non-blocking toast notifications and confirmation modals; add PDF preview/citation drawer; expose `GROQ_API_KEY` health status banner in UI when backend config is invalid. |

---

## 11. Production Readiness Checklist

To promote this POC to production, the following mandatory gaps must be closed:

1. **Fix Packaging & Config Drift:** Add `frontend/public/` (or remove the `COPY` line in `frontend/Dockerfile`), add `frontend/.env.example`, and remove stale `run.sh` references.
2. **Externalize State:** Move `SessionMemory` to Redis (with TTL) and vector storage to a managed/client-server ChromaDB instance, Qdrant, or `pgvector` so backend workers can scale horizontally (`--workers > 1`).
3. **Non-Blocking Ingestion:** Run CPU-bound PyMuPDF/embedding calls off the asyncio event loop (`run_in_executor` or task queue).
4. **Security Hardening:** Enforce authentication, per-user document isolation, rate limiting, `%PDF-` magic-header validation, and HTTPS/WSS termination (required for Web Speech API in production browsers).
5. **Commercial TTS SLA:** Replace `edge-tts` (which relies on Microsoft Edge's undocumented consumer endpoint and can break without notice) with a supported commercial API or self-hosted neural TTS (e.g., Kokoro/Piper).
6. **Observability & Error Handling:** Replace `print()` statements with structured JSON logging, add `/ready` readiness check (validating Groq key + Chroma health), add Prometheus metrics (TTFT, TTS latency, WS active connections), and integrate Sentry.
7. **Automated Testing & CI:** Add `pytest` unit/integration tests (mocked Groq + temp Chroma), Playwright E2E tests, and GitHub Actions running `tsc`, `eslint`, `next build`, `pytest`, and `docker compose build`.

---

## 12. Development Roadmap

| Priority | Workstream | Concrete Tasks | Complexity | Est. Effort |
|---|---|---|---|---|
| **P0 — Critical Blockers** | Config & Packaging Fixes | Supply valid `GROQ_API_KEY` & verify live RAG; fix `frontend/Dockerfile` (`public/` dir); create `frontend/.env.example`; add `/ready` endpoint surfacing missing API key in UI. | Low | **0.5 – 1 day** |
| **P1 — Stabilization & Core Fixes** | Correctness & Async Hygiene | Inject `session.summary` into `rag.py`; wrap `ingest_pdf` / `similarity_search` in `asyncio.to_thread`; add STT language selector in `page.tsx`; migrate deprecated LangChain imports (`langchain-huggingface`, `langchain-chroma`); add `pytest` suite. | Medium | **3 – 5 days** |
| **P2 — Production Hardening** | Security, State & Observability | Add auth (JWT/OAuth) & per-tenant document isolation; externalize session state to Redis with TTL; add rate limiting & structured logging; replace `alert()` with toast/modal UI; configure TLS (`wss://`) & CI/CD. | High | **2 – 3 weeks** |
| **P3 — AI & Capability Upgrades** | Quality & Cross-Browser Voice | Combine lang-detect + query-rewrite into 1 LLM call; add hybrid BM25+vector search & reranker; add Groq Whisper STT fallback for Firefox; add OCR for scanned PDFs; swap `edge-tts` for SLA-backed TTS. | High | **2 – 4 weeks** |

---

## 13. Cost & Resource Requirements

> [!NOTE]
> Live cloud billing has not been measured (`Not Verified` / `Requires Further Investigation`). The figures below reflect observed local footprints and architectural cost drivers.

| Resource Area | Current POC Requirement | Production Scaling Considerations |
|---|---|---|
| **Local / Container Compute** | `~2.2 GB` disk for dependencies (`1.7 GB` Python venv w/ PyTorch + `453 MB` `node_modules` + `90.9 MB` model). Minimum **2 vCPU / 4 GB RAM** recommended for backend container due to PyTorch + `all-MiniLM-L6-v2` + ChromaDB in RAM. | Separating embedding inference or switching to ONNX/API embeddings drastically shrinks container image size and RAM footprint. |
| **LLM Inference (`Groq`)** | Uses `llama-3.3-70b-versatile` (up to 3 calls per user turn: language detect + query rewrite + chat completion, plus periodic summarization). Free tier is rate-limited; paid usage scales per input/output token. | Merging detect + rewrite cuts call count by 33%; prompt caching / smaller rewrite model (`llama-3.1-8b-instant`) reduces token cost & latency. |
| **Text-to-Speech (`edge-tts`)** | **$0** (unofficial Microsoft Edge endpoint). | **High business risk for production:** no SLA or commercial license guarantee. Production requires Azure Speech / ElevenLabs / OpenAI TTS (per-character pricing) or self-hosted GPU/CPU TTS. |
| **Speech-to-Text (Web Speech API)** | **$0** (browser-native). | Free, but Chrome/Safari/Edge only and quality varies; adding Whisper fallback introduces per-minute audio transcription cost. |
| **Storage & Hosting** | Local filesystem / single Docker volume (`backend_data`). | Managed vector DB / object storage (S3 + `pgvector`/Qdrant) + Redis + PaaS/container hosting (`FRONTEND` + `BACKEND`). |

---

## 14. Final Assessment

### 14.1 Overall Evaluation
The **Voice Chatbot** POC demonstrates a clean, thoughtfully engineered **real-time streaming voice pipeline**. Its standout strengths are the **generation-ID concurrency model** (`SessionState` + `generationIdRef` + `playbackEpochRef`), **sentence-buffered streaming TTS**, and **strict language-anchoring prompt design**. The UI is cohesive and responsive.

However, the project is currently at an **Early Functional POC / Pre-Alpha** maturity stage:
- Core RAG intelligence cannot run out-of-the-box without configuring `GROQ_API_KEY`.
- Key advertised capabilities—multilingual *voice* input (`rec.lang = 'en-US'`), long-context *memory summarization* (`self.summary` unused), and *Docker Compose deployment* (`frontend/Dockerfile` broken)—have implementation gaps.
- Lack of automated tests, single-worker in-memory state, synchronous PDF ingestion on the event loop, and absence of authentication preclude production use without hardening.

### 14.2 Recommended Next Steps
1. **Immediate (Today):** Add a valid `GROQ_API_KEY` to `backend/.env`, restart Uvicorn on port `8001`, and verify live multi-turn & multilingual RAG answers end-to-end in Chrome.
2. **Short-Term (This Week):** Fix `frontend/Dockerfile` (`public/`), add `frontend/.env.example`, wire `session.summary` into `rag.py`, offload PDF/Chroma sync calls via `asyncio.to_thread`, and establish a baseline `pytest` + Playwright test suite.
3. **Pre-Production:** Implement authentication, Redis-backed sessions, commercial TTS replacement, and CI/CD validation before onboarding external users.
