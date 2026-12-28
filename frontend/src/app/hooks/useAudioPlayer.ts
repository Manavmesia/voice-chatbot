import { useRef, useCallback, useEffect, useMemo } from 'react';

type WindowWithWebkitAudio = Window & {
  webkitAudioContext?: typeof AudioContext;
};

/**
 * Manages gapless, sequential MP3 playback via the Web Audio API.
 * AudioContext is created without a fixed sampleRate so the browser resamples
 * Edge TTS output (24 kHz) to its native rate automatically.
 */
export function useAudioPlayer(onPlaybackComplete?: () => void) {
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const activeSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const nextStartTimeRef = useRef<number>(0);
  const playbackEpochRef = useRef<number>(0);
  const decodeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const isPlayingRef = useRef<boolean>(false);
  // Chunks received but not yet scheduled (still decoding).
  const pendingChunksRef = useRef<number>(0);
  const onPlaybackCompleteRef = useRef(onPlaybackComplete);
  useEffect(() => {
    onPlaybackCompleteRef.current = onPlaybackComplete;
  }, [onPlaybackComplete]);
  const setPlayingState = useCallback((playing: boolean) => {
    isPlayingRef.current = playing;
  }, []);

  const getIsPlaying = useCallback(() => isPlayingRef.current, []);

  // Playback is over only when nothing is sounding AND nothing is still decoding.
  const finishIfIdle = useCallback(() => {
    if (!isPlayingRef.current || pendingChunksRef.current > 0 || activeSourcesRef.current.length > 0) return;
    setPlayingState(false);
    console.log('[AudioPlayer] Playback complete.');
    onPlaybackCompleteRef.current?.();
  }, [setPlayingState]);

  const initContext = useCallback(async (): Promise<AudioContext> => {
    if (!audioContextRef.current || audioContextRef.current.state === 'closed') {
      const AudioContextClass =
        window.AudioContext || (window as WindowWithWebkitAudio).webkitAudioContext;
      if (!AudioContextClass) {
        throw new Error('Web Audio API is not supported in this browser.');
      }
      const ctx = new AudioContextClass();
      audioContextRef.current = ctx;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      analyser.connect(ctx.destination);
      analyserRef.current = analyser;
      console.log(`[AudioPlayer] Context created. Sample rate: ${ctx.sampleRate} Hz`);
    }
    if (audioContextRef.current.state === 'suspended') {
      try {
        await audioContextRef.current.resume();
        console.log('[AudioPlayer] Context resumed.');
      } catch (err) {
        console.warn('[AudioPlayer] Failed to resume AudioContext:', err);
      }
    }
    return audioContextRef.current;
  }, []);

  const playChunk = useCallback(async (base64Data: string) => {
    if (!base64Data) return;
    const epoch = playbackEpochRef.current;
    // Report "playing" from the moment audio arrives, not from when decoding ends.
    pendingChunksRef.current += 1;
    setPlayingState(true);

    // Chain decoding and scheduling sequentially so chunks never play out of order.
    decodeQueueRef.current = decodeQueueRef.current.then(async () => {
      if (epoch !== playbackEpochRef.current) {
        return;
      }
      try {
        const ctx = await initContext();
        const analyser = analyserRef.current;
        if (!analyser || epoch !== playbackEpochRef.current || ctx.state === 'closed') {
          return;
        }

        const binary = window.atob(base64Data);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

        let audioBuffer: AudioBuffer;
        try {
          audioBuffer = await ctx.decodeAudioData(bytes.buffer.slice(0));
        } catch (err) {
          console.error(`[AudioPlayer] decodeAudioData failed (${bytes.length} bytes):`, err);
          return;
        }

        // Discard chunk if stopPlayback() was called while decodeAudioData was awaiting.
        if (epoch !== playbackEpochRef.current || audioContextRef.current !== ctx || ctx.state === ('closed' as AudioContextState)) {
          return;
        }

        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(analyser);

        const now = ctx.currentTime;
        const startTime = Math.max(now, nextStartTimeRef.current);
        source.start(startTime);
        nextStartTimeRef.current = startTime + audioBuffer.duration;

        activeSourcesRef.current.push(source);
        console.log(`[AudioPlayer] Chunk scheduled: start=${startTime.toFixed(3)}s dur=${audioBuffer.duration.toFixed(3)}s`);

        source.onended = () => {
          activeSourcesRef.current = activeSourcesRef.current.filter(s => s !== source);
          finishIfIdle();
        };
      } catch (err) {
        console.error('[AudioPlayer] Unexpected error in playChunk:', err);
      } finally {
        // stopPlayback() already reset the count for older epochs.
        if (epoch === playbackEpochRef.current) {
          pendingChunksRef.current -= 1;
          finishIfIdle();
        }
      }
    });

    await decodeQueueRef.current;
  }, [initContext, setPlayingState, finishIfIdle]);

  const stopPlayback = useCallback(() => {
    playbackEpochRef.current += 1;
    const count = activeSourcesRef.current.length;
    activeSourcesRef.current.forEach(source => {
      try { source.onended = null; source.stop(); } catch { /* already stopped */ }
    });
    activeSourcesRef.current = [];
    pendingChunksRef.current = 0;
    nextStartTimeRef.current = 0;
    setPlayingState(false);
    if (count > 0) console.log(`[AudioPlayer] Stopped ${count} source(s).`);
  }, [setPlayingState]);

  const analyserDataRef = useRef<Uint8Array<ArrayBuffer> | null>(null);

  const getAnalyserData = useCallback((): Uint8Array | null => {
    if (!analyserRef.current) return null;
    // Reused: this is read on every animation frame.
    if (analyserDataRef.current?.length !== analyserRef.current.frequencyBinCount) {
      analyserDataRef.current = new Uint8Array(analyserRef.current.frequencyBinCount);
    }
    const data = analyserDataRef.current;
    analyserRef.current.getByteFrequencyData(data);
    return data;
  }, []);

  useEffect(() => {
    return () => {
      playbackEpochRef.current += 1;
      activeSourcesRef.current.forEach(source => {
        try { source.onended = null; source.stop(); } catch { /* already stopped */ }
      });
      activeSourcesRef.current = [];
      if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
        audioContextRef.current.close().catch(() => {});
      }
    };
  }, []);

  const unlockAudio = useCallback(async (): Promise<void> => {
    try {
      await initContext();
    } catch (err) {
      console.warn('[AudioPlayer] Could not unlock AudioContext:', err);
    }
  }, [initContext]);

  return useMemo(
    () => ({ getIsPlaying, playChunk, stopPlayback, getAnalyserData, unlockAudio }),
    [getIsPlaying, playChunk, stopPlayback, getAnalyserData, unlockAudio]
  );
}
