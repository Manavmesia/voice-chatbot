/**
 * The mic stays open while the assistant talks, so on speakers the recognizer
 * also hears the assistant. These helpers tell the user's words apart from that
 * echo by comparing what was heard with the text being spoken.
 */

// Chinese and Japanese have no spaces, so each character counts as a word.
const WORD = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]|(?:(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])[\p{L}\p{M}\p{N}'’])+/gu;

const STOP_WORDS = new Set(['stop', 'wait', 'pause', 'quiet', 'enough', 'ruko', 'रुको', 'रुकिए', 'बस', 'બસ']);

/** Shortest run of words matching the reply that is treated as echo at the start. */
const ECHO_RUN = 3;

function words(text: string) {
  return Array.from(text.toLowerCase().matchAll(WORD), (m) => ({ word: m[0], index: m.index }));
}

/** Drop leading words that repeat a stretch of the reply (recognizer merged echo + user). */
export function stripEcho(heard: string, reply: string): string {
  const said = ` ${words(reply).map((w) => w.word).join(' ')} `;
  const tokens = words(heard);
  let start = 0;
  while (start < tokens.length) {
    let length = 0;
    while (
      start + length < tokens.length &&
      said.includes(` ${tokens.slice(start, start + length + 1).map((w) => w.word).join(' ')} `)
    ) length++;
    if (length < ECHO_RUN) break;
    start += length;
  }
  return start < tokens.length ? heard.slice(tokens[start].index).trim() : '';
}

/** True for a short command such as "stop" or "wait", which is not a question. */
export function isStopCommand(text: string): boolean {
  const tokens = words(text);
  return tokens.length > 0 && tokens.length <= 3 && tokens.some((t) => STOP_WORDS.has(t.word));
}

/** The user's words within `heard`, or '' if it is only echo or noise. */
export function userSpeech(heard: string, reply: string): string {
  const rest = stripEcho(heard, reply);
  const vocabulary = new Set(words(reply).map((w) => w.word));
  const tokens = words(rest);
  const novel = tokens.filter((t) => !vocabulary.has(t.word));
  if (isStopCommand(rest) && novel.some((t) => STOP_WORDS.has(t.word))) return rest;
  // One stray word is usually a misheard echo or background noise.
  return novel.length >= 2 && novel.length / tokens.length >= 0.4 ? rest : '';
}
