import asyncio
import atexit
import base64
import logging
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pymupdf as fitz

# Isolate test data and keep HuggingFace strictly offline during tests.
_TEST_DATA_DIR = tempfile.mkdtemp(prefix="vc_unit_test_")
atexit.register(shutil.rmtree, _TEST_DATA_DIR, ignore_errors=True)
os.environ["DATA_DIR"] = _TEST_DATA_DIR
os.environ["HF_HUB_OFFLINE"] = "1"
# A dummy key: tests never call Groq, and must not depend on backend/.env.
os.environ["GROQ_API_KEY"] = "test-key"

from fastapi.testclient import TestClient  # noqa: E402
from starlette.websockets import WebSocketDisconnect  # noqa: E402

from app import config, main  # noqa: E402
from app.memory import MemoryManager, SessionMemory  # noqa: E402
from app.rag import VALID_LANG_CODES, RAGEngine, error_message  # noqa: E402
from app.speech import LANGUAGE_VOICE_MAP, EdgeTTS, SentenceBuffer  # noqa: E402


class TestSentenceBuffer(unittest.TestCase):
    def test_short_sentences_are_preserved(self):
        buf = SentenceBuffer()
        out = buf.add_text("Hello world. Yes! How are you doing? ")
        out.extend(buf.flush())
        self.assertEqual(out, ["Hello world.", "Yes!", "How are you doing?"])

    def test_preamble_before_code_fence_is_preserved(self):
        buf = SentenceBuffer()
        out = buf.add_text(
            "Here is an example:\n```python\nprint('hi. bye.')\n```\nAnd it is done now."
        )
        out.extend(buf.flush())
        self.assertEqual(out, ["Here is an example:", "And it is done now."])

    def test_abbreviations_decimals_ellipses_and_numbered_lists(self):
        buf = SentenceBuffer()
        out = buf.add_text(
            "Dr. Smith tested v3.11 and e.g. app.py...\n1. First item\n2. Second item."
        )
        out.extend(buf.flush())
        self.assertEqual(
            out,
            ["Dr. Smith tested v3.11 and e.g. app.py... First item Second item."],
        )

    def test_markdown_links_and_multilingual_endings(self):
        buf = SentenceBuffer()
        out = buf.add_text("Read [the docs](https://example.com) now। これです。")
        out.extend(buf.flush())
        self.assertEqual(out, ["Read the docs now।", "これです。"])

    def test_unclosed_code_fence_on_flush_is_discarded(self):
        buf = SentenceBuffer()
        out = buf.add_text("Intro text.\n```js\nconsole.log(1)")
        out.extend(buf.flush())
        self.assertEqual(out, ["Intro text."])


    def test_splitting_does_not_depend_on_how_the_stream_is_chunked(self):
        text = "Use v3.11 of app.py, e.g. today. Dr. Smith agrees... Pi is 3.14! Done."
        whole = SentenceBuffer()
        expected = whole.add_text(text) + whole.flush()
        for size in (1, 2, 3, 7):
            with self.subTest(chunk_size=size):
                buf, out = SentenceBuffer(), []
                for i in range(0, len(text), size):
                    out += buf.add_text(text[i : i + size])
                self.assertEqual(out + buf.flush(), expected)


class TestEdgeTTS(unittest.IsolatedAsyncioTestCase):
    def test_all_valid_lang_codes_have_voices(self):
        missing = VALID_LANG_CODES - set(LANGUAGE_VOICE_MAP.keys())
        self.assertEqual(missing, set(), f"Missing TTS voice mappings for: {missing}")

    async def test_unspeakable_input_returns_empty_bytes(self):
        tts = EdgeTTS()
        self.assertEqual(await tts.synthesize_sentence_async("..."), b"")
        self.assertEqual(await tts.synthesize_sentence_async("```python\nx = 1\n```"), b"")


class TestMemoryManager(unittest.IsolatedAsyncioTestCase):
    async def test_summarization_preserves_concurrent_messages(self):
        class SlowLLM:
            async def ainvoke(self, _messages):
                await asyncio.sleep(0.05)
                return SimpleNamespace(content="Summarized context.")

        mem = SessionMemory("s1", llm=SlowLLM())
        for i in range(16):
            mem.add_message("user" if i % 2 == 0 else "assistant", f"msg-{i}")

        task = asyncio.create_task(mem.summarize_if_needed(threshold=14, keep_latest=6))
        await asyncio.sleep(0.01)
        # Append a new turn while summarization LLM call is in flight.
        mem.add_message("user", "new-during-summarize")
        await task

        self.assertEqual(mem.get_summary(), "Summarized context.")
        contents = [m["content"] for m in mem.get_messages()]
        self.assertIn("new-during-summarize", contents)
        self.assertEqual(len(contents), 7)

    def test_lru_eviction(self):
        mgr = MemoryManager(max_sessions=2)
        mgr.get_session("a")
        mgr.get_session("b")
        mgr.get_session("a")  # Touch 'a' so 'b' becomes LRU.
        mgr.get_session("c")
        self.assertIn("a", mgr.sessions)
        self.assertIn("c", mgr.sessions)
        self.assertNotIn("b", mgr.sessions)


class TestAPIAndWebSocket(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        doc = fitz.open()
        page = doc.new_page()
        page.insert_text((72, 72), "FastAPI uses Starlette and Pydantic for APIs.")
        cls.valid_pdf = doc.tobytes()
        cls.client = TestClient(main.app)

    def tearDown(self):
        for item in main.rag_engine.list_pdfs():
            main.rag_engine.delete_pdf(item["filename"])
        main.memory_manager.sessions.clear()

    def test_pdf_lifecycle_and_edge_cases(self):
        self.assertEqual(self.client.get("/health").json(), {"status": "ok"})

        # Reject non-PDF and empty file
        r_bad = self.client.post(
            "/api/pdfs/upload",
            files=[("files", ("notes.txt", b"hello", "text/plain"))],
        )
        self.assertEqual(r_bad.json()["status"], "error")

        r_empty = self.client.post(
            "/api/pdfs/upload",
            files=[("files", ("empty.pdf", b"", "application/pdf"))],
        )
        self.assertEqual(r_empty.json()["status"], "error")

        # Upload valid PDF
        r_ok = self.client.post(
            "/api/pdfs/upload",
            files=[("files", ("guide #1.pdf", self.valid_pdf, "application/pdf"))],
        )
        self.assertEqual(r_ok.status_code, 200)
        self.assertEqual(r_ok.json()["status"], "success")

        # Overwrite with corrupt PDF must preserve previous valid copy
        r_corrupt = self.client.post(
            "/api/pdfs/upload",
            files=[("files", ("guide #1.pdf", b"not-a-pdf", "application/pdf"))],
        )
        self.assertEqual(r_corrupt.json()["status"], "error")
        listed = self.client.get("/api/pdfs/list").json()
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]["status"], "indexed")

        # Reindex & delete with URL-encoded filename
        self.assertEqual(self.client.post("/api/pdfs/reindex").json()["status"], "success")
        r_del = self.client.delete("/api/pdfs/delete/guide%20%231.pdf")
        self.assertEqual(r_del.status_code, 200)
        self.assertEqual(self.client.get("/api/pdfs/list").json(), [])

    def _upload(self, name, content):
        response = self.client.post(
            "/api/pdfs/upload", files=[("files", (name, content, "application/pdf"))]
        )
        return response.json()

    def test_upload_rejects_unsafe_names(self):
        for name in ("../escape.pdf", "nested/file.pdf", ".hidden.pdf"):
            with self.subTest(name=name):
                self.assertEqual(self._upload(name, self.valid_pdf)["status"], "error")
        self.assertEqual(self.client.get("/api/pdfs/list").json(), [])

    def test_upload_rejects_oversized_file(self):
        with patch.object(config, "MAX_UPLOAD_MB", 1):
            result = self._upload("big.pdf", b"0" * (1024 * 1024 + 1))
        self.assertIn("upload limit", result["failed"][0]["error"])

    def test_delete_missing_file_returns_404(self):
        self.assertEqual(self.client.delete("/api/pdfs/delete/nope.pdf").status_code, 404)

    def test_websocket_survives_bad_messages(self):
        with self.client.websocket_connect("/ws/chat/ws_bad") as ws:
            ws.receive_json()
            for bad in ("not json", "[1, 2]"):
                ws.send_text(bad)
                self.assertEqual(ws.receive_json()["type"], "error")
            ws.send_json({"type": "clear-memory"})
            self.assertEqual(ws.receive_json()["type"], "memory-cleared")

    def test_websocket_interrupt_then_new_question(self):
        async def fake_stream(question, history, summary=""):
            yield {"type": "language", "language_name": "English", "language_code": "en"}
            yield {"type": "text", "content": f"Answer to {question}. "}
            if question == "slow":
                await asyncio.sleep(60)

        with (
            patch.object(main.rag_engine, "stream_query", new=fake_stream),
            patch.object(main.edge_tts, "synthesize_sentence_async", new=AsyncMock(return_value=b"x")),
            self.client.websocket_connect("/ws/chat/ws_int") as ws,
        ):
            ws.receive_json()
            ws.send_json({"type": "text-query", "text": "slow", "generationId": 1})
            while ws.receive_json()["type"] != "llm-chunk":
                pass
            ws.send_json({"type": "interrupt"})
            ws.send_json({"type": "text-query", "text": "next", "generationId": 2})
            while (message := ws.receive_json())["type"] != "response-complete":
                pass
            self.assertEqual(message["generationId"], 2)

        history = main.memory_manager.get_session("ws_int").get_messages()
        self.assertEqual([m["content"] for m in history if m["role"] == "user"], ["slow", "next"])

    def test_websocket_missing_key_does_not_pollute_memory(self):
        with patch.object(config, "GROQ_API_KEY", ""):
            with self.client.websocket_connect("/ws/chat/ws_err") as ws:
                self.assertEqual(ws.receive_json()["type"], "connection-status")
                ws.send_json({"type": "text-query", "text": "Hello", "generationId": 1})
                err = ws.receive_json()
                self.assertEqual(err["type"], "error")
                self.assertEqual(err["generationId"], 1)
        self.assertEqual(main.memory_manager.get_session("ws_err").get_messages(), [])

    def test_websocket_streaming_pipeline_and_memory(self):
        async def fake_stream(question, history, summary=""):
            yield {"type": "language", "language_name": "English", "language_code": "en"}
            yield {"type": "text", "content": "Hello world. "}
            yield {"type": "text", "content": "FastAPI is fast."}

        fake_audio = b"FAKE_MP3_BYTES"
        with (
            patch.object(main.rag_engine, "stream_query", side_effect=fake_stream),
            patch.object(
                main.edge_tts,
                "synthesize_sentence_async",
                new=AsyncMock(return_value=fake_audio),
            ),
        ):
            with self.client.websocket_connect("/ws/chat/ws_ok") as ws:
                self.assertEqual(ws.receive_json()["type"], "connection-status")
                ws.send_json({"type": "text-query", "text": "Tell me about FastAPI", "generationId": 7})

                events = []
                while True:
                    msg = ws.receive_json()
                    events.append(msg)
                    if msg["type"] == "response-complete":
                        break

                types = [e["type"] for e in events]
                self.assertIn("language-detected", types)
                self.assertIn("llm-chunk", types)
                self.assertIn("audio-chunk", types)
                audio_msgs = [e for e in events if e["type"] == "audio-chunk"]
                self.assertEqual(len(audio_msgs), 2)
                self.assertEqual(base64.b64decode(audio_msgs[0]["audio"]), fake_audio)
                self.assertEqual(events[-1]["generationId"], 7)

                msgs = main.memory_manager.get_session("ws_ok").get_messages()
                self.assertEqual(len(msgs), 2)
                self.assertEqual(msgs[0]["role"], "user")
                self.assertEqual(msgs[1]["role"], "assistant")

                ws.send_json({"type": "clear-memory"})
                cleared = ws.receive_json()
                self.assertEqual(cleared["type"], "memory-cleared")
                self.assertNotIn("ws_ok", main.memory_manager.sessions)


class TestQueryAnalysis(unittest.IsolatedAsyncioTestCase):
    def _llm(self, reply):
        calls = []

        class StrictLLM:
            async def ainvoke(self, messages):
                calls.append(messages)
                # Some Groq models reject a request made of a system message only.
                if not any(m.type == "human" for m in messages):
                    raise ValueError("No user query found in messages.")
                return SimpleNamespace(content=reply)

        patcher = patch.object(main.rag_engine, "rewrite_llm", StrictLLM())
        patcher.start()
        self.addCleanup(patcher.stop)
        return calls

    async def test_language_and_query_come_from_one_request(self):
        calls = self._llm("Hindi|hi\nWhat is the kettle's warranty?")
        history = [{"role": "user", "content": "Tell me about the kettle."}]
        result = await main.rag_engine.analyze_query("uski warranty?", history)
        self.assertEqual(result, ("Hindi", "hi", "What is the kettle's warranty?"))
        self.assertEqual(len(calls), 1)
        self.assertIn("Tell me about the kettle.", calls[0][-1].content)

    async def test_unreadable_replies_fall_back_safely(self):
        for reply, expected in (
            ("", ("English", "en", "q?")),
            ("Klingon|zz\nA question?", ("English", "en", "A question?")),
            ("A question?", ("English", "en", "A question?")),
            ("German|de", ("German", "de", "q?")),
        ):
            with self.subTest(reply=reply):
                self._llm(reply)
                self.assertEqual(await main.rag_engine.analyze_query("q?", []), expected)


class TestSecurityAndLimits(unittest.TestCase):
    client = TestClient(main.app)

    def test_other_websites_cannot_write_or_connect(self):
        evil = {"origin": "https://evil.example"}
        self.assertEqual(self.client.post("/api/pdfs/reindex", headers=evil).status_code, 403)
        upload = self.client.post(
            "/api/pdfs/upload", headers=evil, files=[("files", ("a.pdf", b"x", "application/pdf"))]
        )
        self.assertEqual(upload.status_code, 403)
        with self.assertRaises(WebSocketDisconnect):
            with self.client.websocket_connect("/ws/chat/x", headers=evil) as ws:
                ws.receive_json()

    def test_the_app_itself_is_allowed(self):
        for headers in (
            {},
            {"origin": "http://localhost:3000"},
            {"origin": "http://127.0.0.1:3000", "host": "localhost:8000"},
            {"origin": "http://192.168.1.5:3000", "host": "192.168.1.5:8000"},
            {"origin": "http://app.local:3000", "host": "api:8000", "x-forwarded-host": "app.local:3000"},
        ):
            with self.subTest(headers=headers):
                self.assertTrue(main.origin_allowed(headers))
        self.assertFalse(main.origin_allowed({"origin": "null", "host": "localhost:8000"}))

    def test_overlong_question_is_refused(self):
        with self.client.websocket_connect("/ws/chat/long") as ws:
            ws.receive_json()
            ws.send_json({"type": "text-query", "text": "a" * (config.MAX_QUERY_CHARS + 1), "generationId": 1})
            self.assertIn("too long", ws.receive_json()["message"])

    def test_provider_error_details_are_not_shown(self):
        self.assertNotIn("org_secret", error_message(RuntimeError("org_secret limit")))


class TestLimitsAndIndexSafety(unittest.TestCase):
    client = TestClient(main.app)

    def tearDown(self):
        for item in main.rag_engine.list_pdfs():
            main.rag_engine.delete_pdf(item["filename"])

    def _add(self, name, text="The kettle holds 1.7 litres."):
        doc = fitz.open()
        doc.new_page().insert_text((72, 72), text)
        path = config.DOCUMENTS_DIR / name
        path.write_bytes(doc.tobytes())
        self.assertEqual(main.rag_engine.ingest_pdf(str(path), name)["status"], "success")
        return path

    def _chunks(self):
        return {p["filename"]: p["chunks_count"] for p in main.rag_engine.list_pdfs()}

    def test_too_many_files_are_refused(self):
        files = [("files", (f"{i}.pdf", b"x", "application/pdf")) for i in range(config.MAX_FILES_PER_UPLOAD + 1)]
        self.assertEqual(self.client.post("/api/pdfs/upload", files=files).status_code, 400)

    def test_question_rate_is_limited_per_connection(self):
        state = main.SessionState()
        self.assertTrue(all(state.allow_question() for _ in range(config.MAX_QUESTIONS_PER_MINUTE)))
        self.assertFalse(state.allow_question())
        state.question_times[0] -= 61
        self.assertTrue(state.allow_question())

    def test_a_failed_write_keeps_the_old_index(self):
        path = self._add("a.pdf")
        with patch.object(type(main.rag_engine.db._collection), "upsert", side_effect=RuntimeError("disk full")):
            self.assertEqual(main.rag_engine.ingest_pdf(str(path), "a.pdf")["status"], "error")
        self.assertEqual(self._chunks(), {"a.pdf": 1})

    def test_reindex_drops_orphans_and_keeps_documents_that_fail(self):
        keep, gone = self._add("keep.pdf"), self._add("gone.pdf")
        gone.unlink()
        keep.write_bytes(b"now corrupt")
        self.assertEqual(main.rag_engine.reindex_all()["status"], "partial_success")
        stored = main.rag_engine.db._collection.get(include=["metadatas"])
        self.assertEqual({m["source"] for m in stored["metadatas"]}, {"keep.pdf"})

    def test_logs_do_not_contain_what_the_user_asked(self):
        with patch.object(config, "GROQ_API_KEY", ""), self.assertLogs(level="DEBUG") as logs:
            logging.getLogger("app").debug("marker")
            with self.client.websocket_connect("/ws/chat/quiet") as ws:
                ws.receive_json()
                ws.send_json({"type": "text-query", "text": "my secret question", "generationId": 1})
                ws.receive_json()
        self.assertNotIn("secret", "\n".join(logs.output))


class TestDataDirectory(unittest.TestCase):
    def test_relative_data_dir_does_not_depend_on_the_working_directory(self):
        code = "from app import config; print(config.DATA_DIR)"
        with tempfile.TemporaryDirectory() as elsewhere:
            env = {**os.environ, "DATA_DIR": "./data", "PYTHONPATH": str(config.BASE_DIR)}
            out = subprocess.check_output([sys.executable, "-c", code], cwd=elsewhere, env=env, text=True)
        self.assertEqual(out.strip(), str(config.BASE_DIR / "data"))


class TestMemorySafety(unittest.IsolatedAsyncioTestCase):
    def _memory(self, llm):
        memory = SessionMemory("s", llm=llm)
        for i in range(16):
            memory.add_message("user", f"m{i}")
        return memory

    async def test_failed_summary_keeps_the_history(self):
        class Broken:
            async def ainvoke(self, _):
                raise RuntimeError("rate limited")

        memory = self._memory(Broken())
        await memory.summarize_if_needed()
        self.assertEqual(len(memory.get_messages()), 16)

    async def test_two_summaries_at_once_do_not_drop_turns(self):
        class Slow:
            async def ainvoke(self, _):
                await asyncio.sleep(0.02)
                return SimpleNamespace(content="summary")

        memory = self._memory(Slow())
        await asyncio.gather(memory.summarize_if_needed(), memory.summarize_if_needed())
        self.assertEqual([m["content"] for m in memory.get_messages()], [f"m{i}" for i in range(10, 16)])


class TestStartupWithoutKey(unittest.TestCase):
    def test_app_can_start_so_it_can_report_the_missing_key(self):
        with patch.dict(os.environ), patch.object(config, "GROQ_API_KEY", ""):
            os.environ.pop("GROQ_API_KEY", None)
            RAGEngine()


class TestResponsePipeline(unittest.IsolatedAsyncioTestCase):
    """Slow TTS with fast LLM output, so sentences pile up in the queue."""

    def setUp(self):
        main.memory_manager.sessions.clear()
        self.sent = []

        async def send_json(message):
            self.sent.append(message)

        async def synthesize(sentence, language_code="en"):
            await asyncio.sleep(0.01)
            return sentence.encode()

        self.ws = SimpleNamespace(send_json=send_json)
        patcher = patch.object(main.edge_tts, "synthesize_sentence_async", new=synthesize)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _stream(self, chunks, then_wait=False):
        async def fake(question, history, summary=""):
            yield {"type": "language", "language_name": "English", "language_code": "en"}
            for chunk in chunks:
                yield {"type": "text", "content": chunk}
            if then_wait:
                await asyncio.sleep(60)

        patcher = patch.object(main.rag_engine, "stream_query", new=fake)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _pipeline(self, session_id):
        return main.run_response_pipeline("q", session_id, self.ws, main.SessionState(), 1)

    async def test_every_sentence_is_spoken_once_in_order(self):
        for count in (1, 2, 3, 5, 8):
            with self.subTest(sentences=count):
                self.sent.clear()
                sentences = [f"Sentence number {i}." for i in range(count)]
                self._stream([s + " " for s in sentences])
                await asyncio.wait_for(self._pipeline(f"order{count}"), timeout=5)
                spoken = [base64.b64decode(m["audio"]).decode() for m in self.sent if m["type"] == "audio-chunk"]
                self.assertEqual(spoken, sentences)
                self.assertEqual(self.sent[-1]["type"], "response-complete")

    async def test_empty_reply_reports_an_error(self):
        self._stream([])
        await asyncio.wait_for(self._pipeline("empty"), timeout=5)
        self.assertEqual(self.sent[-1]["type"], "error")
        self.assertEqual(main.memory_manager.get_session("empty").get_messages(), [])

    async def test_interrupted_turn_is_remembered_once(self):
        self._stream(["Partial answer. "], then_wait=True)
        task = asyncio.create_task(self._pipeline("cut"))
        await asyncio.sleep(0.05)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        messages = main.memory_manager.get_session("cut").get_messages()
        self.assertEqual([m["content"] for m in messages], ["q", "Partial answer. "])


if __name__ == "__main__":
    unittest.main()
