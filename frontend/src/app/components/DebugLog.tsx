'use client';

// A live log of the speech recognition and playback state machine. Events always
// go to the console; open the page with ?debug to also see them on screen.
import { useEffect, useState, useSyncExternalStore } from 'react';

const MAX_LOG = 40;
type LogEntry = { t: string; msg: string };
const listeners = new Set<(entry: LogEntry) => void>();

export function dbg(msg: string) {
  const now = new Date();
  const t = `${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}.${String(now.getMilliseconds()).padStart(3, '0')}`;
  console.log(`[DBG ${t}] ${msg}`);
  listeners.forEach((fn) => fn({ t, msg }));
}

const subscribeNever = () => () => {};
const wantsPanel = () => new URLSearchParams(window.location.search).has('debug');

export function DebugLog() {
  const visible = useSyncExternalStore(subscribeNever, wantsPanel, () => false);
  const [log, setLog] = useState<LogEntry[]>([]);

  useEffect(() => {
    if (!visible) return;
    const add = (entry: LogEntry) => setLog((prev) => [entry, ...prev].slice(0, MAX_LOG));
    listeners.add(add);
    return () => { listeners.delete(add); };
  }, [visible]);

  if (!visible) return null;
  return (
    <div className="fixed bottom-4 right-4 w-[420px] max-w-[calc(100vw-2rem)] max-h-[280px] overflow-y-auto rounded-xl bg-black/90 border border-white/10 p-3 font-mono text-[10px] leading-4 text-green-400 z-50 shadow-2xl">
      <div className="text-white/50 mb-1 font-bold tracking-widest text-[9px]">STT / TTS DEBUG LOG</div>
      {log.length === 0 && <div className="text-white/30">No events yet…</div>}
      {log.map((e, i) => (
        <div key={i} className="border-b border-white/5 py-0.5">
          <span className="text-white/40 mr-1">{e.t}</span>
          <span>{e.msg}</span>
        </div>
      ))}
    </div>
  );
}
