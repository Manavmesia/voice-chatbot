'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useAudioPlayer } from './hooks/useAudioPlayer';
import { FormattedMessage } from './components/FormattedMessage';
import { isStopCommand, stripEcho, userSpeech } from './echo';

const API_BASE = '';
const WS_BASE = process.env.NEXT_PUBLIC_WS_BASE ?? 'ws://localhost:8000';

// ---------------------------------------------------------------------------
// Debug logger — shows a live event log in the UI so we can see exactly what
// the speech recognition and TTS state machine is doing without opening DevTools.
// ---------------------------------------------------------------------------
const MAX_LOG = 40;
// How long after playback the mic may still be hearing the end of it.
const ECHO_TAIL_MS = 1500;
type LogEntry = { t: string; msg: string };
let _logListeners: Array<(e: LogEntry) => void> = [];
function dbg(msg: string) {
  const now = new Date();
  const t = `${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}.${String(now.getMilliseconds()).padStart(3,'0')}`;
  console.log(`[DBG ${t}] ${msg}`);
  const entry = { t, msg };
  _logListeners.forEach(fn => fn(entry));
}
function useDebugLog() {
  const [log, setLog] = useState<LogEntry[]>([]);
  useEffect(() => {
    const fn = (e: LogEntry) => setLog(prev => [e, ...prev].slice(0, MAX_LOG));
    _logListeners.push(fn);
    return () => { _logListeners = _logListeners.filter(x => x !== fn); };
  }, []);
  return log;
}

interface SpeechRecognitionResultItem {
  transcript: string;
}

interface SpeechRecognitionResult {
  isFinal: boolean;
  0: SpeechRecognitionResultItem;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResult>;
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((err: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

type WindowWithSpeech = Window & {
  SpeechRecognition?: SpeechRecognitionConstructor;
  webkitSpeechRecognition?: SpeechRecognitionConstructor;
};

interface PDFFile {
  filename: string;
  size_bytes: number;
  chunks_count: number;
  status?: 'indexed' | 'not_indexed';
}

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  isInterrupted?: boolean;
}

export default function Home() {
  const debugLog = useDebugLog();
  const [pdfs, setPdfs] = useState<PDFFile[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [partialTranscript, setPartialTranscript] = useState<string>('');
  const [connectionStatus, setConnectionStatus] = useState<'disconnected' | 'connecting' | 'connected'>('disconnected');
  const [assistantStatus, setAssistantStatus] = useState<'idle' | 'listening' | 'thinking' | 'speaking'>('idle');
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [isUploading, setIsUploading] = useState<boolean>(false);
  const [isReindexing, setIsReindexing] = useState<boolean>(false);
  const [dragActive, setDragActive] = useState<boolean>(false);
  const [detectedLanguage, setDetectedLanguage] = useState<string>('');
  const [speechLang, setSpeechLang] = useState<string>('en-US');

  const [connectionError, setConnectionError] = useState<string>('');
  
  // Manual text query state
  const [textInput, setTextInput] = useState<string>('');
  
  // Refs
  const sessionIdRef = useRef<string>('');
  const wsRef = useRef<WebSocket | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const animationRef = useRef<number | null>(null);
  const generationIdRef = useRef<number>(0);
  const assistantStatusRef = useRef<'idle' | 'listening' | 'thinking' | 'speaking'>('idle');
  const isResponseStreamingRef = useRef<boolean>(false);
  const connectionStatusRef = useRef<'disconnected' | 'connecting' | 'connected'>('disconnected');
  const isRecordingRef = useRef<boolean>(false);
  const speechLangRef = useRef<string>('en-US');
  // Text of the latest reply, used to recognise the assistant's own voice.
  const replyRef = useRef<string>('');
  const playbackEndedAtRef = useRef<number>(0);
  // True from the moment speech cuts off a reply until that phrase is final.
  const bargingInRef = useRef<boolean>(false);

  const disconnectSessionRef = useRef<() => void>(() => {});
  
  const updateAssistantStatus = useCallback((status: 'idle' | 'listening' | 'thinking' | 'speaking') => {
    assistantStatusRef.current = status;
    setAssistantStatus(status);
  }, []);

  const updateConnectionStatus = useCallback((status: 'disconnected' | 'connecting' | 'connected') => {
    connectionStatusRef.current = status;
    setConnectionStatus(status);
  }, []);

  useEffect(() => {
    isRecordingRef.current = isRecording;
  }, [isRecording]);

  useEffect(() => {
    speechLangRef.current = speechLang;
  }, [speechLang]);

  // Fetch PDFs from the backend
  const fetchPDFs = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/pdfs/list`);
      if (res.ok) {
        const data = await res.json();
        setPdfs(data);
      }
    } catch (err) {
      console.error('Error fetching PDFs:', err);
    }
  }, []);
  
  // Playback Hook — called when all queued audio has finished playing.
  const playbackCompleteRef = useRef<() => void>(() => {});
  const audioPlayer = useAudioPlayer(() => playbackCompleteRef.current());
  
  // Generate session ID on client mount and load PDFs
  useEffect(() => {
    sessionIdRef.current = `session_${Math.random().toString(36).substring(2, 11)}`;
    let cancelled = false;
    fetch(`${API_BASE}/api/pdfs/list`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && Array.isArray(data)) {
          setPdfs(data);
        }
      })
      .catch((err) => {
        console.error('Error fetching PDFs:', err);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  
  // Auto-scroll chat transcripts
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, partialTranscript]);
  
  // Core upload logic
  const uploadFiles = async (files: FileList) => {
    if (files.length === 0) return;
    
    // Filter to only PDF files
    const pdfFiles = Array.from(files).filter(
      file => file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')
    );
    if (pdfFiles.length === 0) {
      alert("Please upload PDF documents only.");
      return;
    }

    setIsUploading(true);
    const formData = new FormData();
    for (let i = 0; i < pdfFiles.length; i++) {
      formData.append('files', pdfFiles[i]);
    }
    
    try {
      const res = await fetch(`${API_BASE}/api/pdfs/upload`, {
        method: 'POST',
        body: formData,
      });
      
      if (res.ok) {
        const data = await res.json();
        await fetchPDFs();
        if (Array.isArray(data.failed) && data.failed.length > 0) {
          const details = data.failed
            .map((f: { filename?: string; error?: string }) => `${f.filename || 'file'}: ${f.error || 'Failed'}`)
            .join('\n');
          alert(`Some files failed to upload:\n${details}`);
        }
      } else {
        const errData = await res.json().catch(() => ({}));
        alert(`Upload failed (${res.status}): ${errData.detail || res.statusText || 'Unknown error'}`);
      }
    } catch (err) {
      console.error('Error uploading files:', err);
      alert('Network error occurred during PDF upload.');
    } finally {
      setIsUploading(false);
    }
  };

  // Handle PDF upload via select
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files) return;
    await uploadFiles(e.target.files);
    e.target.value = ''; // Reset input
  };

  // Drag and Drop Handlers
  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") {
      setDragActive(true);
    } else if (e.type === "dragleave") {
      setDragActive(false);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      await uploadFiles(e.dataTransfer.files);
    }
  };
  
  // Handle PDF deletion
  const handleDeletePDF = async (filename: string) => {
    if (!confirm(`Are you sure you want to delete ${filename}?`)) return;
    
    try {
      const res = await fetch(`${API_BASE}/api/pdfs/delete/${encodeURIComponent(filename)}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        await fetchPDFs();
      } else {
        const errData = await res.json().catch(() => ({}));
        alert(`Delete failed: ${errData.detail || res.statusText || 'Unknown error'}`);
      }
    } catch (err) {
      console.error('Error deleting PDF:', err);
      alert('Network error occurred while deleting PDF.');
    }
  };
  
  // Handle PDF reindexing
  const handleReindex = async () => {
    setIsReindexing(true);
    try {
      const res = await fetch(`${API_BASE}/api/pdfs/reindex`, {
        method: 'POST',
      });
      if (res.ok) {
        const data = await res.json();
        await fetchPDFs();
        if (Array.isArray(data.errors) && data.errors.length > 0) {
          alert(`Re-indexed with errors:\n${data.errors.join('\n')}`);
        } else {
          alert('All PDFs have been successfully re-indexed!');
        }
      } else {
        alert('Failed to re-index PDFs.');
      }
    } catch (err) {
      console.error('Error reindexing:', err);
      alert('Network error occurred while re-indexing PDFs.');
    } finally {
      setIsReindexing(false);
    }
  };
  
  // ---------------------------------------------------------------------------
  // Speech Recognition
  //
  // The mic stays open for the whole session, including while the assistant
  // talks, so the user can interrupt just by speaking. See echo.ts for how the
  // assistant's own voice is ignored.
  // ---------------------------------------------------------------------------
  const stopSpeechRecognition = useCallback(() => {
    dbg('stopSpeechRecognition');
    if (recognitionRef.current) {
      recognitionRef.current.onend = null;
      try { recognitionRef.current.stop(); } catch { /* already stopped */ }
      recognitionRef.current = null;
    }
    setIsRecording(false);
  }, []);

  const cleanupSessionState = useCallback(() => {
    isResponseStreamingRef.current = false;
    bargingInRef.current = false;
    replyRef.current = '';
    updateConnectionStatus('disconnected');
    updateAssistantStatus('idle');
    setPartialTranscript('');
    setDetectedLanguage('');
    stopSpeechRecognition();
    audioPlayer.stopPlayback();
  }, [stopSpeechRecognition, audioPlayer, updateConnectionStatus, updateAssistantStatus]);

  const disconnectSession = useCallback(() => {
    if (wsRef.current) {
      const ws = wsRef.current;
      wsRef.current = null;
      ws.onopen = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      ws.close();
    }
    cleanupSessionState();
  }, [cleanupSessionState]);

  useEffect(() => {
    disconnectSessionRef.current = disconnectSession;
  }, [disconnectSession]);

  useEffect(() => {
    return () => { disconnectSessionRef.current(); };
  }, []);

  const startSpeechRecognitionRef = useRef<() => void>(() => {});

  // Cut off the current reply: silence it, cancel it on the server, and ignore
  // anything of it still in flight.
  const interruptResponse = useCallback(() => {
    dbg('interruptResponse');
    isResponseStreamingRef.current = false;
    if (audioPlayer.getIsPlaying()) playbackEndedAtRef.current = Date.now();
    audioPlayer.stopPlayback();
    generationIdRef.current += 1;
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'interrupt' }));
    }
    setMessages((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.role === 'assistant') {
        return [...prev.slice(0, -1), { ...last, isInterrupted: true }];
      }
      return prev;
    });
    updateAssistantStatus('listening');
  }, [audioPlayer, updateAssistantStatus]);

  const startSpeechRecognition = useCallback(() => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    const win = window as WindowWithSpeech;
    const SpeechRecognition = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      alert("Web Speech Recognition API is not supported in this browser. Voice input is disabled, but you can still type messages.");
      return;
    }

    // Tear down any stale instance cleanly.
    if (recognitionRef.current) {
      recognitionRef.current.onend = null;
      try { recognitionRef.current.stop(); } catch { /* already stopped */ }
      recognitionRef.current = null;
    }

    const rec = new SpeechRecognition();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = speechLangRef.current;

    rec.onstart = () => {
      dbg('STT onstart');
      setIsRecording(true);
      if (assistantStatusRef.current === 'idle') {
        updateAssistantStatus('listening');
      }
    };

    rec.onresult = (event: SpeechRecognitionEventLike) => {
      let interim = '';
      let final = '';
      for (let i = event.resultIndex; i < event.results.length; ++i) {
        if (event.results[i].isFinal) {
          final += event.results[i][0].transcript;
        } else {
          interim += event.results[i][0].transcript;
        }
      }
      dbg(`STT onresult interim="${interim.trim()}" final="${final.trim()}"`);

      const busy = isResponseStreamingRef.current || audioPlayer.getIsPlaying();
      const echoPossible = busy || Date.now() - playbackEndedAtRef.current < ECHO_TAIL_MS;
      const clean = (heard: string) => {
        if (!heard) return '';
        // Already known to be the user: only trim echo off the front.
        if (bargingInRef.current) return stripEcho(heard, replyRef.current);
        return echoPossible ? userSpeech(heard, replyRef.current) : heard;
      };
      const heard = clean(`${final} ${interim}`.trim());
      if (heard && busy) {
        interruptResponse();
        bargingInRef.current = true;
      }
      interim = heard ? clean(interim.trim()) : '';
      final = heard ? clean(final.trim()) : '';
      if (final) bargingInRef.current = false;
      // "Stop" only silences the assistant; it is not a question.
      if (final && echoPossible && isStopCommand(final)) {
        final = '';
        setPartialTranscript('');
      }

      if (interim.trim()) {
        setPartialTranscript(interim);
        if (assistantStatusRef.current !== 'thinking') {
          updateAssistantStatus('listening');
        }
      }

      if (final.trim()) {
        const spokenQuery = final.trim();
        setPartialTranscript('');
        generationIdRef.current += 1;
        const nextGenId = generationIdRef.current;
        isResponseStreamingRef.current = true;
        replyRef.current = '';
        dbg(`STT final → sending query gen=${nextGenId} "${spokenQuery.slice(0,40)}"`);
        setMessages((prev) => [
          ...prev,
          { id: `user_${Date.now()}_${nextGenId}`, role: 'user', content: spokenQuery },
        ]);
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'text-query', text: spokenQuery, generationId: nextGenId }));
          updateAssistantStatus('thinking');
        }
      }
    };

    rec.onerror = (err: SpeechRecognitionErrorEventLike) => {
      dbg(`STT onerror: ${err.error}`);
      if (err.error === 'no-speech') return; // normal silence — onend restarts
      setIsRecording(false);
      const fatalErrors = ['not-allowed', 'audio-capture', 'service-not-allowed'];
      if (fatalErrors.includes(err.error)) {
        rec.onend = null;
        disconnectSession();
        if (err.error === 'not-allowed') {
          alert("Microphone access was denied. Please grant microphone permission and try again.");
        } else if (err.error === 'audio-capture') {
          alert("No microphone found. Please connect a microphone and try again.");
        } else {
          alert(`Speech recognition error: ${err.error}.`);
        }
      }
      // Non-fatal (network, aborted): onend fires next and auto-restarts.
    };

    rec.onend = () => {
      dbg('STT onend');
      recognitionRef.current = null;
      setIsRecording(false);
      // A phrase that never became final must not stay on screen.
      bargingInRef.current = false;
      setPartialTranscript('');
      // Browsers end recognition now and then; keep listening. A timer, unlike
      // requestAnimationFrame, still runs when the tab is in the background.
      setTimeout(() => {
        if (!recognitionRef.current) startSpeechRecognitionRef.current();
      }, 100);
    };

    recognitionRef.current = rec;
    try {
      rec.start();
      dbg('STT started lang=' + rec.lang);
    } catch (e) {
      dbg('STT start() threw: ' + String(e));
      recognitionRef.current = null;
      setIsRecording(false);
    }
  }, [audioPlayer, disconnectSession, interruptResponse, updateAssistantStatus]);

  useEffect(() => {
    startSpeechRecognitionRef.current = startSpeechRecognition;
  }, [startSpeechRecognition]);

  useEffect(() => {
    playbackCompleteRef.current = () => {
      playbackEndedAtRef.current = Date.now();
      if (connectionStatusRef.current !== 'connected') return;
      // A gap between sentences: more audio is coming.
      if (isResponseStreamingRef.current) return;
      updateAssistantStatus('listening');
    };
  }, [updateAssistantStatus]);

  // Toggle the voice assistant session connection
  const toggleVoiceSession = async () => {
    if (connectionStatus === 'connected') {
      disconnectSession();
    } else if (connectionStatus === 'disconnected') {
      await connectSession();
    }
  };
  
  const connectSession = async () => {
    if (wsRef.current) {
      disconnectSession();
    }
    // Rotate session ID when clearing the UI transcript so stale backend memory does not leak.
    sessionIdRef.current = `session_${Math.random().toString(36).substring(2, 11)}`;
    
    setConnectionError('');
    void audioPlayer.unlockAudio();
    updateConnectionStatus('connecting');
    setMessages([]);
    setPartialTranscript('');
    setDetectedLanguage('');
    generationIdRef.current = 0;
    isResponseStreamingRef.current = false;
    
    try {
      const wsUrl = `${WS_BASE}/ws/chat/${sessionIdRef.current}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;
      
      ws.onopen = () => {
        if (wsRef.current !== ws) return;
        updateConnectionStatus('connected');
        updateAssistantStatus('idle');
        // Start client voice transcription immediately
        startSpeechRecognition();
      };
      
      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        wsRef.current = null;
        cleanupSessionState();
      };
      
      ws.onerror = (err) => {
        if (wsRef.current !== ws) return;
        console.error('WebSocket Error:', err);
        setConnectionError(`Unable to connect to WebSocket server at ${WS_BASE}. Ensure the backend is running.`);
        wsRef.current = null;
        cleanupSessionState();
      };
      
      ws.onmessage = (event) => {
        if (wsRef.current !== ws) return;
        let data: {
          type?: string;
          generationId?: number;
          status?: string;
          language_name?: string;
          language_code?: string;
          text?: string;
          audio?: string;
          message?: string;
        };
        try {
          data = JSON.parse(event.data);
        } catch (err) {
          console.error('Invalid WebSocket JSON:', err);
          return;
        }
        
        // If message has a generationId and it's not the active one, discard it
        if (data.generationId !== undefined && data.generationId !== generationIdRef.current) {
          console.log(`Discarding stale WebSocket message of type ${data.type} (generation ID: ${data.generationId}, current: ${generationIdRef.current})`);
          return;
        }
        
        switch (data.type) {
          case 'connection-status':
            console.log('Session connection verified:', data.status);
            break;
            
          case 'language-detected':
            setDetectedLanguage(data.language_name || '');
            // Map backend ISO code back to a BCP-47 tag the browser STT understands.
            if (data.language_code) {
              const langMap: Record<string, string> = {
                en: 'en-US', hi: 'hi-IN', gu: 'gu-IN', mr: 'mr-IN',
                ta: 'ta-IN', te: 'te-IN', kn: 'kn-IN', ml: 'ml-IN',
                bn: 'bn-IN', pa: 'pa-IN', fr: 'fr-FR', de: 'de-DE',
                es: 'es-ES', it: 'it-IT', pt: 'pt-BR', ar: 'ar-SA',
                zh: 'zh-CN', ja: 'ja-JP', ko: 'ko-KR', ru: 'ru-RU',
                nl: 'nl-NL', tr: 'tr-TR', pl: 'pl-PL', sv: 'sv-SE',
                da: 'da-DK', fi: 'fi-FI', no: 'nb-NO', cs: 'cs-CZ',
                sk: 'sk-SK', ro: 'ro-RO', hu: 'hu-HU', uk: 'uk-UA',
                vi: 'vi-VN', th: 'th-TH', id: 'id-ID', ms: 'ms-MY',
              };
              const bcp47 = langMap[data.language_code] ?? speechLangRef.current;
              if (bcp47 !== speechLangRef.current) {
                dbg(`language-detected: switching STT lang ${speechLangRef.current} → ${bcp47}`);
                speechLangRef.current = bcp47;
                setSpeechLang(bcp47);
              }
            }
            break;
            
          case 'llm-chunk':
            // AI is generating text
            if (!data.text) break;
            replyRef.current += data.text;
            updateAssistantStatus('speaking');
            setMessages((prev) => {
              const last = prev[prev.length - 1];
              if (last && last.role === 'assistant') {
                return [
                  ...prev.slice(0, -1),
                  { ...last, content: last.content + data.text },
                ];
              } else {
                return [
                  ...prev,
                  { id: `ai_${Date.now()}_${data.generationId ?? generationIdRef.current}`, role: 'assistant', content: data.text || '' },
                ];
              }
            });
            break;
            
          case 'audio-chunk':
            if (data.audio) {
              updateAssistantStatus('speaking');
              void audioPlayer.playChunk(data.audio);
            }
            break;

          case 'response-complete':
            isResponseStreamingRef.current = false;
            // If audio is still playing, the playback callback updates the status.
            if (!audioPlayer.getIsPlaying()) updateAssistantStatus('listening');
            break;

          case 'memory-cleared':
            dbg('WS memory-cleared');
            isResponseStreamingRef.current = false;
            audioPlayer.stopPlayback();
            replyRef.current = '';
            setMessages([]);
            setPartialTranscript('');
            setDetectedLanguage('');
            updateAssistantStatus('listening');
            break;

          case 'error':
            dbg(`WS error: ${data.message}`);
            isResponseStreamingRef.current = false;
            audioPlayer.stopPlayback();
            updateAssistantStatus('listening');
            alert(`Server Error: ${data.message}`);
            break;
            
          default:
            console.log('Unhandled WebSocket message:', data);
        }
      };
      
    } catch (err) {
      console.error('Failed to establish WebSocket connection:', err);
      wsRef.current = null;
      cleanupSessionState();
    }
  };
  
  // Handle text question manual submission
  const handleTextSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const query = textInput.trim();
    if (!query || connectionStatus !== 'connected') return;

    void audioPlayer.unlockAudio();

    // Cut off a reply that is still being generated or played.
    if (audioPlayer.getIsPlaying() || assistantStatusRef.current === 'speaking' || isResponseStreamingRef.current) {
      interruptResponse();
    }
    generationIdRef.current += 1;
    const nextGenId = generationIdRef.current;
    isResponseStreamingRef.current = true;

    replyRef.current = '';
    // Add user message to transcript.
    setMessages((prev) => [
      ...prev,
      { id: `user_${Date.now()}_${nextGenId}`, role: 'user', content: query },
    ]);

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: 'text-query',
        text: query,
        generationId: nextGenId,
      }));
      updateAssistantStatus('thinking');
      console.log(`[TextSubmit] Sent query gen=${nextGenId}`);
    }

    setTextInput('');
  };
  
  // Clear chat logs and history
  const handleClearHistory = () => {
    isResponseStreamingRef.current = false;
    audioPlayer.stopPlayback();
    generationIdRef.current += 1;
    if (connectionStatus === 'connected' && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'clear-memory' }));
    } else {
      setMessages([]);
      setDetectedLanguage('');
    }
  };
  
  // Dynamic Canvas Waveform Visualizer
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    
    const handleResize = () => {
      if (canvas && canvas.parentElement) {
        canvas.width = canvas.parentElement.clientWidth || 400;
        canvas.height = 140;
      }
    };
    window.addEventListener('resize', handleResize);
    handleResize();
    
    let phase = 0;
    
    const drawWavyCircle = (
      context: CanvasRenderingContext2D,
      cx: number,
      cy: number,
      radius: number,
      noiseAmplitude: number,
      noiseFrequency: number,
      noisePhase: number,
      color: string,
      audioData: Uint8Array | null,
      isFilled = true
    ) => {
      context.beginPath();
      const numPoints = 80;
      for (let i = 0; i <= numPoints; i++) {
        const angle = (i / numPoints) * Math.PI * 2;
        
        let freqFactor = 0;
        if (audioData && audioData.length > 0) {
          const bin = Math.floor((Math.abs(Math.sin(angle * 3)) * audioData.length) / 2) % audioData.length;
          freqFactor = audioData[bin] / 255;
        }
        
        const noise = Math.sin(angle * noiseFrequency + noisePhase) * noiseAmplitude * (0.2 + 0.8 * freqFactor);
        const currentR = Math.max(5, radius + noise);
        const x = cx + Math.cos(angle) * currentR;
        const y = cy + Math.sin(angle) * currentR;
        
        if (i === 0) {
          context.moveTo(x, y);
        } else {
          context.lineTo(x, y);
        }
      }
      context.closePath();
      if (isFilled) {
        context.fillStyle = color;
        context.fill();
      } else {
        context.strokeStyle = color;
        context.lineWidth = 1.5;
        context.stroke();
      }
    };
    
    const render = () => {
      if (!ctx || !canvas) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      
      const width = canvas.width;
      const height = canvas.height;
      const centerX = width / 2;
      const centerY = height / 2;
      
      const currentAssistantStatus = assistantStatusRef.current;
      const currentConnectionStatus = connectionStatusRef.current;
      const currentlyRecording = isRecordingRef.current;

      // State A: AI is Speaking -> draw reactive fluid orb
      if (currentAssistantStatus === 'speaking') {
        const audioData = audioPlayer.getAnalyserData();
        let volume = 0;
        if (audioData && audioData.length > 0) {
          let sum = 0;
          for (let i = 0; i < audioData.length; i++) {
            sum += audioData[i];
          }
          volume = sum / audioData.length;
        }
        
        const baseRadius = 35;
        const volumeBoost = (volume / 255) * 20;
        const pulse = 1 + Math.sin(phase * 1.5) * 0.04;
        const r = (baseRadius + volumeBoost) * pulse;
        
        ctx.shadowBlur = 0;
        
        // Layer 1: Outer faint wavy ring
        drawWavyCircle(ctx, centerX, centerY, r * 1.35, 12, 5, phase * 0.8, 'rgba(255, 255, 255, 0.08)', audioData, false);
        
        // Layer 2: Middle overlapping semi-transparent fluid shapes
        drawWavyCircle(ctx, centerX, centerY, r * 1.2, 8, 4, -phase * 1.2, 'rgba(115, 115, 115, 0.12)', audioData, true);
        drawWavyCircle(ctx, centerX, centerY, r * 1.05, 6, 6, phase * 1.4, 'rgba(255, 255, 255, 0.08)', audioData, true);
        
        // Layer 3: Solid Core glowing Orb
        const grad = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, r * 0.85);
        grad.addColorStop(0, '#ffffff');
        grad.addColorStop(0.7, '#d4d4d4');
        grad.addColorStop(1, '#737373');
        
        ctx.shadowBlur = 25;
        ctx.shadowColor = 'rgba(255, 255, 255, 0.45)';
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r * 0.85, 0, Math.PI * 2);
        ctx.fill();
      }
      // State B: Listening -> Draw active white pulsing orb + expanding rings
      else if (currentAssistantStatus === 'listening' || (currentlyRecording && currentAssistantStatus !== 'thinking')) {
        const r = 35 + Math.sin(phase * 2.5) * 2;
        
        ctx.shadowBlur = 0;
        const numRings = 2;
        for (let i = 0; i < numRings; i++) {
          const ringProgress = ((phase * 0.08 + i * 0.5) % 1.0);
          const ringRadius = r + ringProgress * 45;
          const ringOpacity = (1 - ringProgress) * 0.35;
          ctx.strokeStyle = `rgba(255, 255, 255, ${ringOpacity})`;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(centerX, centerY, ringRadius, 0, Math.PI * 2);
          ctx.stroke();
        }
        
        const grad = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, r);
        grad.addColorStop(0, '#ffffff');
        grad.addColorStop(1, '#a3a3a3');
        
        ctx.shadowBlur = 15;
        ctx.shadowColor = 'rgba(255, 255, 255, 0.3)';
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r, 0, Math.PI * 2);
        ctx.fill();
      }
      // State C: Thinking -> Loading/processing rotating circle loader
      else if (currentAssistantStatus === 'thinking') {
        const r = 33 + Math.sin(phase * 1.5) * 1.2;
        
        const grad = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, r);
        grad.addColorStop(0, '#e5e5e5');
        grad.addColorStop(1, '#737373');
        
        ctx.shadowBlur = 12;
        ctx.shadowColor = 'rgba(255, 255, 255, 0.2)';
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r, 0, Math.PI * 2);
        ctx.fill();
        
        ctx.shadowBlur = 0;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r + 10, 0, Math.PI * 2);
        ctx.stroke();
        
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r + 10, phase * 0.8, phase * 0.8 + Math.PI * 0.6);
        ctx.stroke();
      }
      // State D: Connected but Idle -> calm, slow breathing gray orb + subtle background wave
      else if (currentConnectionStatus === 'connected') {
        const r = 32 + Math.sin(phase * 0.6) * 1.5;
        
        ctx.shadowBlur = 0;
        ctx.strokeStyle = 'rgba(115, 115, 115, 0.15)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let x = 0; x < width; x += 5) {
          const y = centerY + Math.sin(x * 0.01 + phase * 0.4) * 4;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        
        const grad = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, r);
        grad.addColorStop(0, '#a3a3a3');
        grad.addColorStop(1, '#404040');
        
        ctx.shadowBlur = 8;
        ctx.shadowColor = 'rgba(255, 255, 255, 0.08)';
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r, 0, Math.PI * 2);
        ctx.fill();
      }
      // State E: Disconnected -> static faint dashed line + dark orb
      else {
        const r = 30;
        ctx.shadowBlur = 0;
        
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(0, centerY);
        ctx.lineTo(centerX - r - 10, centerY);
        ctx.moveTo(centerX + r + 10, centerY);
        ctx.lineTo(width, centerY);
        ctx.stroke();
        ctx.setLineDash([]);
        
        ctx.fillStyle = '#171717';
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(centerX, centerY, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      
      phase += 0.04;
      animationRef.current = requestAnimationFrame(render);
    };
    
    render();
    
    return () => {
      window.removeEventListener('resize', handleResize);
      if (animationRef.current) cancelAnimationFrame(animationRef.current);
    };
  }, [audioPlayer]);

  return (
    <main className="max-w-7xl mx-auto p-4 md:p-8 flex flex-col gap-6 min-h-screen">
      
      {/* Header Bar */}
      <header className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-6 border-b border-white/5">
        <div>
          <h1 className="text-3xl font-extrabold tracking-tight bg-gradient-to-r from-white via-neutral-200 to-neutral-400 bg-clip-text text-transparent">
            Antigravity Speech AI
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Real-Time Speech-to-Speech Assistant grounded strictly in your PDF Knowledge Base.
          </p>
        </div>
        
        {/* Connection Status & Voice Controls */}
        <div className="flex flex-wrap items-center gap-3">
          <select
            aria-label="Speech recognition language"
            value={speechLang}
            onChange={(e) => {
              const nextLang = e.target.value;
              setSpeechLang(nextLang);
              speechLangRef.current = nextLang;
              if (connectionStatus === 'connected' && recognitionRef.current) {
                startSpeechRecognition();
              }
            }}
            className="px-2.5 py-1.5 rounded-lg bg-neutral-900 border border-white/10 text-xs text-neutral-300 focus:outline-none focus:border-neutral-500"
            title="Speech input language"
          >
            <option value="en-US">Voice: English (US)</option>
            <option value="hi-IN">Voice: Hindi</option>
            <option value="gu-IN">Voice: Gujarati</option>
            <option value="mr-IN">Voice: Marathi</option>
            <option value="ta-IN">Voice: Tamil</option>
            <option value="te-IN">Voice: Telugu</option>
            <option value="bn-IN">Voice: Bengali</option>
            <option value="es-ES">Voice: Spanish</option>
            <option value="fr-FR">Voice: French</option>
            <option value="de-DE">Voice: German</option>
            <option value="ja-JP">Voice: Japanese</option>
            <option value="zh-CN">Voice: Chinese</option>
            <option value="ar-SA">Voice: Arabic</option>
          </select>


          <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-neutral-900 border border-white/5 text-xs font-semibold">
            <span className={`w-2 h-2 rounded-full ${
              connectionStatus === 'connected' ? 'bg-emerald-500 shadow-emerald-500/55 shadow-[0_0_10px_1px]' :
              connectionStatus === 'connecting' ? 'bg-amber-500 animate-pulse' : 'bg-neutral-600'
            }`} />
            {connectionStatus === 'connected' && 'Session Active'}
            {connectionStatus === 'connecting' && 'Connecting...'}
            {connectionStatus === 'disconnected' && 'Disconnected'}
          </div>
          
          <button
            onClick={toggleVoiceSession}
            disabled={connectionStatus === 'connecting'}
            className={`cursor-pointer px-5 py-2 rounded-lg text-sm font-semibold transition-all duration-200 shadow-md disabled:opacity-60 ${
              connectionStatus === 'connected'
                ? 'bg-neutral-900 border border-neutral-800 text-neutral-300 hover:text-white hover:bg-neutral-800 shadow-neutral-950/20'
                : 'bg-white text-black hover:bg-neutral-200 shadow-white/5'
            }`}
          >
            {connectionStatus === 'connected' ? 'End Conversation' : connectionStatus === 'connecting' ? 'Connecting...' : 'Start Conversation'}
          </button>
        </div>
      </header>

      {connectionError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl bg-rose-950/60 border border-rose-500/30 text-rose-200 text-xs"
        >
          <span>{connectionError}</span>
          <button
            type="button"
            onClick={() => setConnectionError('')}
            className="cursor-pointer text-rose-300 hover:text-white font-semibold"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Grid: Sidebar (PDF Panel) + Chat Area */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start flex-grow">
        
        {/* Sidebar: PDF Management (Grid 4/12) */}
        <section className="lg:col-span-4 flex flex-col gap-6 h-full lg:max-h-[75vh]">
          
          {/* PDF Upload panel */}
          <div className="glass-panel rounded-2xl p-5 flex flex-col gap-4">
            <h2 className="text-lg font-bold text-slate-100 flex items-center justify-between">
              <span>PDF Documents</span>
              {pdfs.length > 0 && (
                <button
                  onClick={handleReindex}
                  disabled={isReindexing}
                  className="cursor-pointer text-xs font-semibold text-neutral-400 hover:text-neutral-200 disabled:opacity-50"
                >
                  {isReindexing ? 'Indexing...' : 'Re-index All'}
                </button>
              )}
            </h2>
            
            {/* Drag & Drop area */}
            <label 
              onDragEnter={handleDrag}
              onDragOver={handleDrag}
              onDragLeave={handleDrag}
              onDrop={handleDrop}
              className={`border border-dashed rounded-xl p-6 flex flex-col items-center justify-center cursor-pointer transition-all duration-200 text-center ${
                dragActive 
                  ? 'border-white bg-neutral-900 scale-[1.02]' 
                  : 'border-neutral-800 hover:border-neutral-500 hover:bg-neutral-900/40'
              }`}
            >
              <input
                type="file"
                multiple
                accept=".pdf"
                onChange={handleFileUpload}
                disabled={isUploading}
                className="hidden"
              />
              <svg className={`w-10 h-10 mb-2 transition-transform duration-200 ${dragActive ? 'text-white scale-110' : 'text-neutral-500'}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
              </svg>
              <span className={`text-sm font-medium transition-colors duration-200 ${dragActive ? 'text-neutral-200' : 'text-slate-300'}`}>
                {isUploading ? 'Uploading & Indexing...' : dragActive ? 'Drop your PDFs here!' : 'Drag & Drop or click to upload'}
              </span>
              <span className="text-xs text-neutral-500 mt-1">Only .pdf supported</span>
            </label>
            
            {/* List of active PDFs */}
            <div className="flex flex-col gap-2 overflow-y-auto max-h-[30vh]">
              {pdfs.length === 0 ? (
                <div className="text-center py-6 text-slate-500 text-sm">
                  No documents uploaded. Index a PDF to start grounding the AI.
                </div>
              ) : (
                pdfs.map((pdf) => (
                  <div
                    key={pdf.filename}
                    className="flex items-center justify-between p-2.5 rounded-lg bg-neutral-950 border border-white/5 text-sm"
                  >
                    <div className="flex flex-col gap-0.5 truncate pr-2">
                      <span className="font-medium text-slate-200 truncate">{pdf.filename}</span>
                      <span className="text-xs text-slate-500">
                        {(pdf.size_bytes / 1024 / 1024).toFixed(2)} MB • {pdf.chunks_count} chunks
                        {pdf.status === 'not_indexed' && (
                          <span className="ml-1.5 text-amber-400 font-medium">• Not indexed</span>
                        )}
                      </span>
                    </div>
                    <button
                      onClick={() => handleDeletePDF(pdf.filename)}
                      className="cursor-pointer p-1.5 rounded text-neutral-400 hover:text-white hover:bg-neutral-800 transition-all duration-100"
                      title="Delete document"
                    >
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </section>

        {/* Chat Interface Area (Grid 8/12) */}
        <section className="lg:col-span-8 flex flex-col gap-6 h-full lg:max-h-[75vh]">
          
          {/* Voice Display & visualizer */}
          <div className="glass-panel rounded-2xl p-6 flex flex-col items-center justify-center gap-4 relative overflow-hidden">
            
            {/* Visualizer canvas */}
            <canvas ref={canvasRef} className="w-full h-[140px] block" />
            
            {/* Dynamic Status bubble + interrupt button */}
            <div className="flex items-center gap-3">
              <span className={`w-3 h-3 rounded-full ${
                assistantStatus === 'speaking' ? 'bg-white voice-speaking' :
                assistantStatus === 'thinking' ? 'bg-neutral-400 voice-thinking' :
                assistantStatus === 'listening' ? 'bg-neutral-300 voice-listening' :
                connectionStatus === 'connected' ? 'bg-neutral-500 voice-idle' : 'bg-neutral-800'
              }`} />
              <span className="text-sm font-bold tracking-wide uppercase text-slate-400">
                {connectionStatus === 'connected' ? (
                  assistantStatus === 'speaking' ? 'AI is speaking...' :
                  assistantStatus === 'thinking' ? 'Thinking...' :
                  assistantStatus === 'listening' ? 'Listening...' : 'Listening continuously'
                ) : 'Assistant offline'}
              </span>
            </div>
          </div>
          
          {/* Conversation history transcripts */}
          <div className="glass-panel rounded-2xl p-5 flex flex-col flex-grow min-h-[30vh] overflow-y-auto max-h-[40vh]">
            <div className="flex items-center justify-between border-b border-white/5 pb-2 mb-4">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-bold text-slate-400">Conversation transcript</h3>
                {detectedLanguage && detectedLanguage !== 'English' && (
                  <span className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-neutral-800 border border-neutral-700 text-[10px] font-semibold text-neutral-300">
                    <svg className="w-3 h-3 text-neutral-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 5h12M9 3v2m1.048 9.5A18.022 18.022 0 016.412 9m6.088 9h7M11 21l5-10 5 10M12.751 5C11.783 10.77 8.07 15.61 3 18.129" />
                    </svg>
                    {detectedLanguage}
                  </span>
                )}
              </div>
              <button
                onClick={handleClearHistory}
                className="cursor-pointer text-xs text-slate-400 hover:text-neutral-200"
              >
                Clear History
              </button>
            </div>
            
            <div className="flex flex-col gap-4 flex-grow">
              {messages.length === 0 && !partialTranscript && (
                <div className="flex-grow flex items-center justify-center text-slate-500 text-sm py-12">
                  No conversation logs yet. Click &apos;Start Conversation&apos; and speak into your mic.
                </div>
              )}
              
              {messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`flex flex-col gap-1 ${
                    msg.role === 'user'
                      ? 'self-end items-end max-w-[80%]'
                      : 'self-start items-start w-full'
                  }`}
                >
                  {/* Speaker Label */}
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                    {msg.role === 'user' ? 'You' : 'AI Assistant'}
                  </span>

                  {/* Bubble content */}
                  {msg.role === 'user' ? (
                    <div className="px-4 py-2.5 rounded-2xl rounded-tr-none bg-neutral-200 text-black text-sm leading-relaxed">
                      {msg.content}
                      {msg.isInterrupted && (
                        <span className="text-xs text-rose-600 block mt-1 italic font-medium">
                          (Interrupted)
                        </span>
                      )}
                    </div>
                  ) : (
                    <div className="w-full px-4 py-3 rounded-2xl rounded-tl-none bg-neutral-900 border border-neutral-800">
                      <FormattedMessage content={msg.content} />
                      {msg.isInterrupted && (
                        <span className="text-xs text-rose-500 block mt-2 italic font-medium">
                          (Interrupted)
                        </span>
                      )}
                    </div>
                  )}
                </div>
              ))}
              
              {/* Real-time partial transcript bubble */}
              {partialTranscript && (
                <div className="flex flex-col gap-1 max-w-[85%] self-end items-end animate-pulse">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">You (speaking)</span>
                  <div className="p-3 rounded-2xl text-sm bg-neutral-800/40 text-neutral-300 border border-neutral-800 rounded-tr-none">
                    {partialTranscript}...
                  </div>
                </div>
              )}
              
              <div ref={messagesEndRef} />
            </div>
          </div>
          
          {/* Manual text input option */}
          <form onSubmit={handleTextSubmit} className="flex gap-2">
            <input
              type="text"
              value={textInput}
              onChange={(e) => setTextInput(e.target.value)}
              placeholder={connectionStatus === 'connected' ? "Type a question manually..." : "Start conversation to type..."}
              disabled={connectionStatus !== 'connected'}
              className="flex-grow bg-neutral-950 border border-white/5 rounded-xl px-4 py-3 text-sm focus:outline-none focus:border-neutral-400 transition-colors disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={connectionStatus !== 'connected' || !textInput.trim()}
              className="cursor-pointer bg-white text-black hover:bg-neutral-200 disabled:opacity-50 rounded-xl px-5 py-3 text-sm font-semibold transition-colors"
            >
              Send
            </button>
          </form>
          
        </section>
        
      </div>

      {/* ── Debug overlay (development only) ─────────────────────────────────── */}
      {process.env.NODE_ENV !== 'production' && (
      <div className="fixed bottom-4 right-4 w-[420px] max-h-[280px] overflow-y-auto rounded-xl bg-black/90 border border-white/10 p-3 font-mono text-[10px] leading-4 text-green-400 z-50 shadow-2xl">
        <div className="text-white/50 mb-1 font-bold tracking-widest text-[9px]">STT / TTS DEBUG LOG</div>
        {debugLog.length === 0 && <div className="text-white/30">No events yet…</div>}
        {debugLog.map((e, i) => (
          <div key={i} className="border-b border-white/5 py-0.5">
            <span className="text-white/40 mr-1">{e.t}</span>
            <span>{e.msg}</span>
          </div>
        ))}
      </div>
      )}

    </main>
  );
}
