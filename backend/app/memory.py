import asyncio
import logging
from collections import OrderedDict
from typing import Dict, List

from langchain_core.messages import HumanMessage


log = logging.getLogger(__name__)


class SessionMemory:
    def __init__(self, session_id: str, llm=None):
        self.session_id = session_id
        self.messages: List[Dict[str, str]] = []
        self.summary: str = ""
        self.llm = llm
        self._lock = asyncio.Lock()

    def add_message(self, role: str, content: str) -> None:
        self.messages.append({"role": role, "content": content})

    def get_messages(self) -> List[Dict[str, str]]:
        return [{"role": m["role"], "content": m["content"]} for m in self.messages]

    def get_summary(self) -> str:
        return self.summary

    async def summarize_if_needed(self, threshold: int = 14, keep_latest: int = 6) -> None:
        """Summarises old messages when history exceeds `threshold`, keeping the latest `keep_latest`."""
        # Held for the whole summary so two runs can never drop the same turns twice.
        # add_message() does not take the lock, so new turns still arrive meanwhile.
        async with self._lock:
            if len(self.messages) <= threshold:
                return
            cut = len(self.messages) - keep_latest
            if cut <= 0:
                return
            if not self.llm:
                self.messages = self.messages[cut:]
                return

            conv_str = "".join(
                f"{'User' if m['role'] == 'user' else 'Assistant'}: {m['content']}\n"
                for m in self.messages[:cut]
            )
            prompt = (
                "Summarize the key information and questions from the following conversation history. "
                "Keep the summary concise but capture context for future follow-up questions.\n\n"
                f"Existing Summary (if any): {self.summary}\n\n"
                f"New conversation to add:\n{conv_str}\nUpdated Summary:"
            )
            try:
                response = await self.llm.ainvoke([HumanMessage(content=prompt)])
            except Exception as e:
                # Keep the turns; the next reply will try again.
                log.warning("Summarization failed, keeping the history: %s", e)
                return

            self.summary = response.content.strip()
            self.messages = self.messages[cut:]


class MemoryManager:
    def __init__(self, llm=None, max_sessions: int = 200):
        self.sessions: OrderedDict[str, SessionMemory] = OrderedDict()
        self.llm = llm
        self.max_sessions = max(1, max_sessions)

    def get_session(self, session_id: str) -> SessionMemory:
        if session_id in self.sessions:
            self.sessions.move_to_end(session_id)
            return self.sessions[session_id]
        if len(self.sessions) >= self.max_sessions:
            self.sessions.popitem(last=False)
        session = SessionMemory(session_id, self.llm)
        self.sessions[session_id] = session
        return session

    def clear_session(self, session_id: str) -> None:
        self.sessions.pop(session_id, None)
