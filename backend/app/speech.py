import asyncio
import logging
import re
from typing import List

import edge_tts
from app import config

log = logging.getLogger(__name__)

# ISO 639-1 code → Edge TTS neural voice. Unlisted codes use the English voice.
LANGUAGE_VOICE_MAP: dict[str, str] = {
    "en": "en-US-AriaNeural",
    "hi": "hi-IN-SwaraNeural",
    "gu": "gu-IN-DhwaniNeural",
    "mr": "mr-IN-AarohiNeural",
    "ta": "ta-IN-PallaviNeural",
    "te": "te-IN-ShrutiNeural",
    "kn": "kn-IN-SapnaNeural",
    "ml": "ml-IN-SobhanaNeural",
    "bn": "bn-IN-TanishaaNeural",
    "pa": "pa-IN-OjasveeNeural",
    "fr": "fr-FR-DeniseNeural",
    "de": "de-DE-KatjaNeural",
    "es": "es-ES-ElviraNeural",
    "it": "it-IT-ElsaNeural",
    "pt": "pt-BR-FranciscaNeural",
    "ar": "ar-SA-ZariyahNeural",
    "zh": "zh-CN-XiaoxiaoNeural",
    "ja": "ja-JP-NanamiNeural",
    "ko": "ko-KR-SunHiNeural",
    "ru": "ru-RU-SvetlanaNeural",
    "nl": "nl-NL-ColetteNeural",
    "tr": "tr-TR-EmelNeural",
    "pl": "pl-PL-ZofiaNeural",
    "sv": "sv-SE-SofieNeural",
    "da": "da-DK-ChristelNeural",
    "fi": "fi-FI-NooraNeural",
    "no": "nb-NO-PernilleNeural",
    "cs": "cs-CZ-VlastaNeural",
    "sk": "sk-SK-ViktoriaNeural",
    "ro": "ro-RO-AlinaNeural",
    "hu": "hu-HU-NoemiNeural",
    "uk": "uk-UA-PolinaNeural",
    "vi": "vi-VN-HoaiMyNeural",
    "th": "th-TH-PremwadeeNeural",
    "id": "id-ID-GadisNeural",
    "ms": "ms-MY-YasminNeural",
}

# Minimum cleaned length to bother sending to TTS (avoids API calls for stray punctuation).
_MIN_TTS_LEN = 2

# Strips fenced code blocks first, then markdown links/symbols that should not be spoken aloud.
_CODE_BLOCK_STRIP = re.compile(r'```[\s\S]*?```|```[\s\S]*$')
_MD_LINK_STRIP = re.compile(r'\[([^\]]+)\]\([^)]*\)')
_MD_STRIP = re.compile(
    r'\*{1,3}|`{1,3}|#{1,6}\s?|^\s*[-•*]\s|^\s*\d+\.\s',
    re.MULTILINE,
)


def _strip_markdown(text: str) -> str:
    without_links = _MD_LINK_STRIP.sub(r'\1', text)
    clean = _MD_STRIP.sub("", without_links)
    return re.sub(r'\s+', ' ', clean).strip()


class EdgeTTS:
    def __init__(self, rate: str = None):
        self.rate = rate or config.TTS_RATE

    def _voice(self, language_code: str) -> str:
        return LANGUAGE_VOICE_MAP.get((language_code or "en").lower()[:2], LANGUAGE_VOICE_MAP["en"])

    async def synthesize_sentence_async(self, sentence: str, language_code: str = "en") -> bytes:
        """Synthesize `sentence` to a complete MP3. Returns b'' for unspeakable input or errors."""
        without_code = _CODE_BLOCK_STRIP.sub("", sentence)
        clean = _strip_markdown(without_code)
        if not clean or len(clean) < _MIN_TTS_LEN or not any(ch.isalnum() for ch in clean):
            return b""
        voice = self._voice(language_code)
        try:
            communicate = edge_tts.Communicate(clean, voice, rate=self.rate)

            async def collect() -> bytes:
                chunks: list[bytes] = []
                async for chunk in communicate.stream():
                    if chunk.get("type") == "audio":
                        chunks.append(chunk["data"])
                return b"".join(chunks)

            audio = await asyncio.wait_for(collect(), timeout=config.TTS_TIMEOUT_SECONDS)
            if not audio:
                log.warning("Speech service returned no audio (voice=%s)", voice)
            return audio
        except Exception as e:
            log.error("Speech synthesis failed (voice=%s): %r", voice, e)
            return b""


class SentenceBuffer:
    """
    Accumulates streaming LLM text and emits complete, speakable sentences.

    Boundaries: . ? ! and multilingual sentence terminators (। 。 ？ ！).
    Newlines are intentionally excluded — they appear constantly in markdown
    and produce tiny unspeakable fragments.
    Code fences (``` ... ```) are silently discarded, while speakable text
    preceding a code fence is flushed before entering the code block.
    Segments without alphanumeric content or shorter than MIN_CHARS are discarded.
    """

    ENDINGS = {".", "?", "!", "।", "。", "？", "！"}
    ABBREVS = {"mr", "dr", "ms", "mrs", "prof", "sr", "jr", "vs", "eg", "ie", "st", "etc", "fig", "no"}
    MIN_CHARS = 2

    def __init__(self):
        self.buffer = ""
        self._in_code = False

    def add_text(self, text: str) -> List[str]:
        self.buffer += text
        return self._extract()

    def flush(self) -> List[str]:
        if self._in_code:
            self.buffer = ""
            self._in_code = False
            return []
        remainder = self._clean(self.buffer)
        self.buffer = ""
        return [remainder] if self._is_speakable(remainder) else []

    def _extract(self) -> List[str]:
        sentences: List[str] = []
        while True:
            fence = self.buffer.find("```")
            if fence != -1:
                if not self._in_code:
                    # Extract complete sentences before the fence, then flush any
                    # remaining preamble (e.g. "Here is an example:") before entering code.
                    before = self.buffer[:fence]
                    after = self.buffer[fence + 3:]
                    self.buffer = before
                    sentences.extend(self._extract())
                    if self.buffer:
                        preamble = self._clean(self.buffer)
                        if self._is_speakable(preamble):
                            sentences.append(preamble)
                    self.buffer = after
                    self._in_code = True
                else:
                    self.buffer = self.buffer[fence + 3:]
                    self._in_code = False
                continue
            if self._in_code:
                break
            end = self._end_idx(self.buffer)
            if end == -1:
                break
            raw, self.buffer = self.buffer[: end + 1], self.buffer[end + 1:]
            clean = self._clean(raw)
            if self._is_speakable(clean):
                sentences.append(clean)
        return sentences

    def _end_idx(self, text: str) -> int:
        for i, ch in enumerate(text):
            if ch not in self.ENDINGS:
                continue
            if ch == ".":
                # A dot at the end of the streamed text may be "3." of "3.11" or
                # "e." of "e.g." — wait for more text; flush() handles the last one.
                if i == len(text) - 1:
                    return -1
                # Part of an ellipsis (.. or ...) — skip every dot in the run.
                if (i > 0 and text[i - 1] == ".") or (i + 1 < len(text) and text[i + 1] == "."):
                    continue
                # Decimal, version number, dotted identifier, or domain (e.g. 3.11, app.py, e.g.)
                if 0 < i < len(text) - 1 and text[i - 1].isalnum() and text[i + 1].isalnum():
                    continue
                # Numbered list marker at start of line (e.g. "1. First item")
                if re.search(r'(?:^|\n)\s*\d+$', text[:i]):
                    continue
                # Abbreviation check using a whole-word boundary (supports e.g. / i.e. / Dr.)
                word_match = re.search(r'([A-Za-z]+(?:\.[A-Za-z]+)*)$', text[:i])
                if word_match and word_match.group(1).replace(".", "").lower() in self.ABBREVS:
                    continue
            return i
        return -1

    @classmethod
    def _is_speakable(cls, clean: str) -> bool:
        if not clean or len(clean) < cls.MIN_CHARS or not any(ch.isalnum() for ch in clean):
            return False
        if re.fullmatch(r'\d+\.?', clean):
            return False
        return True

    @staticmethod
    def _clean(text: str) -> str:
        return _strip_markdown(text)
