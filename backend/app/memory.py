import asyncio
import time
from collections import OrderedDict
from typing import Dict, List

from langchain_core.messages import HumanMessage


class SessionMemory:
    def __init__(self, session_id: str, llm=None):
        self.session_id = session_id
        self.messages: List[Dict[str, str]] = []
        self.summary: str = ""
        self.llm = llm
        self._lock = asyncio.Lock()

    def add_message(self, role: str, content: str) -> None:
        self.messages.append({"role": role, "content": content, "timestamp": str(time.time())})

    def get_messages(self) -> List[Dict[str, str]]:
        return [{"role": m["role"], "content": m["content"]} for m in self.messages]

    def get_summary(self) -> str:
        return self.summary

    async def summarize_if_needed(self, threshold: int = 14, keep_latest: int = 6) -> None:
        """Summarises old messages when history exceeds `threshold`, keeping the latest `keep_latest`."""
        async with self._lock:
            if len(self.messages) <= threshold:
                return

            cut = len(self.messages) - keep_latest
            if cut <= 0:
                return
            to_summarize = list(self.messages[:cut])
            existing_summary = self.summary

            if not self.llm:
                self.messages = self.messages[cut:]
                return

        conv_str = "".join(
            f"{'User' if m['role'] == 'user' else 'Assistant'}: {m['content']}\n"
            for m in to_summarize
        )
        prompt = (
            "Summarize the key information and questions from the following conversation history. "
            "Keep the summary concise but capture context for future follow-up questions.\n\n"
            f"Existing Summary (if any): {existing_summary}\n\n"
            f"New conversation to add:\n{conv_str}\nUpdated Summary:"
        )
        try:
            response = await self.llm.ainvoke([HumanMessage(content=prompt)])
            new_summary = response.content.strip()
        except Exception as e:
            print(f"[Memory] Summarization error: {e}")
            new_summary = existing_summary

        # Re-acquire lock and slice from `cut` so messages appended during `ainvoke` are preserved.
        async with self._lock:
            self.summary = new_summary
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
