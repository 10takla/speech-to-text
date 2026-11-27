import { observeRecordingResource } from './parallel-runs/runtime';
import { playAudioElement, type SpeechTimingContext } from './system-speech';
import { WsolaStretcher, type PcmSampleSource } from './pcm-wsola';
import { addSpeechMark, applySavedSpeechRate, clearActiveSpeech, finishSpeechLoading, isOtherSpeechPlaying, isUserPaused, resetSpeechMarks, setActiveSpeech, type SpeechAudio, type SpeechMark, type SpeechScope } from './speech-playback-control';

// Plays speech while it streams in: MP3 (Edge, ElevenLabs) through MediaSource,
// raw 16-bit PCM (Deepgram, Gemini 3.x) through Web Audio. Pauses while a recording runs.

/** Failure of streamed speech; `started` — some audio was already played. */
export class StreamingSpeechError extends Error {
  readonly started: boolean;
  constructor(message: string, started: boolean) { super(message); this.started = started; }
}

export const canStreamMp3 = () => typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/mpeg');

interface Player { push(chunk: Uint8Array): void; end(): Promise<void>; stop(): void }

function mp3Player(volume: number, signal?: AbortSignal, scope?: SpeechScope, timing?: SpeechTimingContext): Player {
  const source = new MediaSource();
  const url = URL.createObjectURL(source);
  const stop = new AbortController();
  const playbackSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let playback: Promise<void> | undefined;
  let buffer: SourceBuffer | undefined;
  let pending: Uint8Array[] = [];
  let ended = false;
  // Appends queued chunks one at a time; closes the stream after the last one.
  const pump = () => {
    if (!buffer || buffer.updating || source.readyState !== 'open') return;
    if (pending.length) {
      const joined = new Uint8Array(pending.reduce((size, chunk) => size + chunk.length, 0));
      pending.reduce((offset, chunk) => { joined.set(chunk, offset); return offset + chunk.length; }, 0);
      pending = [];
      buffer.appendBuffer(joined);
    } else if (ended) source.endOfStream();
  };
  source.addEventListener('sourceopen', () => {
    buffer = source.addSourceBuffer('audio/mpeg');
    buffer.addEventListener('updateend', pump);
    pump();
  }, { once: true });
  const audio = new Audio(url);
  applySavedSpeechRate(audio);
  const cleanup = () => {
    audio.pause();
    URL.revokeObjectURL(url);
  };
  return {
    push(chunk) {
      pending.push(chunk);
      if (!playback) {
        // The overlay controls this element: pause, ±5 s, speed.
        setActiveSpeech(audio, cleanup, scope);
        // Another speech is playing: this one waits ready and starts when the user plays it.
        if (isOtherSpeechPlaying(scope)) audio.dataset.userPaused = 'true';
        playback = playAudioElement(audio, playbackSignal, volume, timing);
      }
      pump();
    },
    async end() {
      ended = true; pump();
      await playback;
    },
    stop() { stop.abort(); void playback?.catch(() => {}); clearActiveSpeech(audio, scope); cleanup(); },
  };
}

interface PcmChunk {
  startSample: number;
  endSample: number;
  buffer: AudioBuffer;
}

// Buffered Web Audio player for streamed 16-bit mono PCM (Deepgram, Gemini 3.x).
// Exposes the SpeechAudio surface so overlay controls and system media keys
// can pause, resume, seek, change speed (pitch-preserved via WSOLA) and replay without re-requesting audio.
class PcmAudio extends EventTarget implements SpeechAudio {
  readonly dataset: Record<string, string | undefined> = {};
  preservesPitch = true;

  private readonly context: AudioContext;
  private readonly gain: GainNode;
  private readonly rate: number;
  private readonly onFirstStart: () => void;
  private readonly onEndedCallback: () => void;

  private chunks: PcmChunk[] = [];
  private totalSamples = 0;
  private streamEnded = false;
  private closed = false;
  private _paused = true;
  private _ended = false;
  private _playbackRate = 1;
  private position = 0;
  private anchorMediaTime = 0;
  private anchorContextTime = 0;
  private clockRunning = false;
  private scheduledChunkIndex = 0;
  private wsola: WsolaStretcher | undefined;
  private nextScheduleTime = 0;
  private activeNodes = new Set<AudioBufferSourceNode>();
  private scheduleGeneration = 0;
  private playGeneration = 0;
  private hasStartedPlayback = false;
  private timeUpdateTimer: ReturnType<typeof setInterval> | undefined;
  private readonly sampleSource: PcmSampleSource;

  constructor(rate: number, volume: number, onFirstStart: () => void, onEnded: () => void) {
    super();
    this.rate = rate;
    this.onFirstStart = onFirstStart;
    this.onEndedCallback = onEnded;
    this.context = new AudioContext({ sampleRate: rate });
    this.gain = this.context.createGain();
    this.gain.gain.value = volume;
    this.gain.connect(this.context.destination);
    this.sampleSource = {
      totalSamples: 0,
      copyInto: (startSample, target, length) => this.copySamples(startSample, target, length),
    };
    Object.defineProperty(this.sampleSource, 'totalSamples', { get: () => this.totalSamples });
  }

  get receivedDuration(): number {
    return this.totalSamples / this.rate;
  }

  get duration(): number {
    return this.streamEnded ? this.receivedDuration : Infinity;
  }

  get paused(): boolean {
    return this._paused;
  }

  get ended(): boolean {
    return this._ended;
  }

  get buffered(): Pick<TimeRanges, 'length' | 'end'> {
    const end = this.receivedDuration;
    return this.totalSamples > 0
      ? { length: 1, end: () => end }
      : { length: 0, end: () => 0 };
  }

  get currentTime(): number {
    if (!this.clockRunning || this._paused) return this.position;
    const elapsed = Math.max(0, this.context.currentTime - this.anchorContextTime);
    return Math.min(this.receivedDuration, this.anchorMediaTime + elapsed * this._playbackRate);
  }

  set currentTime(value: number) {
    if (this.closed || !Number.isFinite(value)) return;
    const max = this.receivedDuration;
    const target = Math.max(0, Math.min(max, value));
    this.position = target;
    if (target < max) this._ended = false;
    if (!this._paused) {
      this.stopScheduledNodes();
      if (this.context.state === 'running') this.scheduleFrom(target, 0);
    }
    this.dispatchEvent(new Event('seeked'));
    this.dispatchEvent(new Event('timeupdate'));
  }

  get playbackRate(): number {
    return this._playbackRate;
  }

  set playbackRate(value: number) {
    if (!Number.isFinite(value) || value <= 0) return;
    if (Math.abs(value - this._playbackRate) < 1e-6) return;
    const current = this.currentTime;
    this._playbackRate = value;
    if (!this._paused) {
      this.position = current;
      this.stopScheduledNodes();
      if (this.context.state === 'running') this.scheduleFrom(current, 0);
    }
    this.dispatchEvent(new Event('ratechange'));
  }

  appendSamples(bytes: Uint8Array): boolean {
    const samples = bytes.length / 2;
    if (!samples || this.closed || this.context.state === 'closed') return false;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const buffer = this.context.createBuffer(1, samples, this.rate);
    const data = buffer.getChannelData(0);
    for (let index = 0; index < samples; index++) data[index] = view.getInt16(index * 2, true) / 32768;
    const startSample = this.totalSamples;
    this.totalSamples += samples;
    this.chunks.push({ startSample, endSample: this.totalSamples, buffer });
    if (!this._paused && this.clockRunning && this.context.state === 'running') {
      if (this.wsola) this.scheduleWsolaBlocks(0.05);
      else this.schedulePendingChunks(0.05);
    }
    this.dispatchEvent(new Event('progress'));
    return true;
  }

  markStreamEnded(): void {
    if (this.streamEnded) return;
    this.streamEnded = true;
    if (this.closed) return;
    this.dispatchEvent(new Event('durationchange'));
    this.dispatchEvent(new Event('progress'));
    if (!this._paused && this.clockRunning) {
      if (this.wsola) this.scheduleWsolaBlocks(0.05);
      else this.checkEnded();
    }
  }

  async play(): Promise<void> {
    if (this.closed) return;
    if (this._ended || (Number.isFinite(this.duration) && this.position >= this.duration)) {
      this.position = 0;
      this._ended = false;
    }
    if (!this._paused) return;
    this._paused = false;
    this._ended = false;
    const playGen = ++this.playGeneration;
    this.startTimeUpdates();
    this.dispatchEvent(new Event('play'));
    // A short lead on initial start absorbs network jitter between the first chunks.
    const lead = this.hasStartedPlayback ? 0 : 0.08;
    if (this.context.state === 'suspended') {
      await this.context.resume();
    }
    if (this.closed || this._paused || playGen !== this.playGeneration) return;
    this.scheduleFrom(this.position, lead);
    this.dispatchEvent(new Event('playing'));
  }

  pause(): void {
    if (this._paused) return;
    this.position = this.currentTime;
    this._paused = true;
    this.playGeneration++;
    this.stopScheduledNodes();
    this.stopTimeUpdates();
    if (!this.closed && this.context.state === 'running') {
      void this.context.suspend().catch(() => {});
    }
    this.dispatchEvent(new Event('pause'));
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this._paused = true;
    this.playGeneration++;
    this.stopScheduledNodes();
    this.stopTimeUpdates();
    this.chunks = [];
    void this.context.close().catch(() => {});
  }

  private startTimeUpdates(): void {
    if (this.timeUpdateTimer !== undefined) return;
    this.timeUpdateTimer = setInterval(() => {
      if (!this._paused && !this.closed) this.dispatchEvent(new Event('timeupdate'));
    }, 200);
  }

  private stopTimeUpdates(): void {
    if (this.timeUpdateTimer === undefined) return;
    clearInterval(this.timeUpdateTimer);
    this.timeUpdateTimer = undefined;
  }

  private stopScheduledNodes(): void {
    this.scheduleGeneration++;
    this.clockRunning = false;
    this.wsola = undefined;
    for (const node of this.activeNodes) {
      node.onended = null;
      try { node.stop(); } catch { /* Already stopped. */ }
      try { node.disconnect(); } catch { /* Already disconnected. */ }
    }
    this.activeNodes.clear();
  }

  private useWsola(): boolean {
    return this.preservesPitch && Math.abs(this._playbackRate - 1) > 1e-4;
  }

  private copySamples(startSample: number, target: Float32Array, length: number): void {
    let written = 0;
    if (startSample < 0) {
      const pad = Math.min(length, -startSample);
      target.fill(0, 0, pad);
      written += pad;
    }
    const start = startSample + written;
    if (written < length && this.chunks.length > 0 && start < this.totalSamples) {
      let lo = 0;
      let hi = this.chunks.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (this.chunks[mid].endSample <= start) lo = mid + 1;
        else hi = mid;
      }
      for (let index = lo; index < this.chunks.length && written < length; index++) {
        const chunk = this.chunks[index];
        const offset = Math.max(0, startSample + written - chunk.startSample);
        const available = chunk.buffer.length - offset;
        if (available <= 0) continue;
        const take = Math.min(length - written, available);
        target.set(chunk.buffer.getChannelData(0).subarray(offset, offset + take), written);
        written += take;
      }
    }
    if (written < length) target.fill(0, written, length);
  }

  private scheduleFrom(targetSeconds: number, leadSeconds: number): void {
    if (this.closed || this._paused || this.context.state !== 'running') return;
    if (this.useWsola()) {
      const startSample = Math.max(0, Math.min(this.totalSamples, Math.round(targetSeconds * this.rate)));
      this.wsola = new WsolaStretcher(this.rate, this._playbackRate, startSample);
      this.anchorMediaTime = startSample / this.rate;
      this.anchorContextTime = this.context.currentTime + leadSeconds;
      this.nextScheduleTime = this.anchorContextTime;
      this.clockRunning = true;
      this.scheduleWsolaBlocks(0.05);
      return;
    }
    this.wsola = undefined;
    let firstIndex = this.chunks.length;
    for (let index = 0; index < this.chunks.length; index++) {
      if (this.chunks[index].endSample / this.rate > targetSeconds + 1e-6) {
        firstIndex = index;
        break;
      }
    }
    this.anchorMediaTime = targetSeconds;
    this.anchorContextTime = this.context.currentTime + leadSeconds;
    this.clockRunning = true;
    this.scheduledChunkIndex = firstIndex;
    this.schedulePendingChunks(0.05);
  }

  private scheduleWsolaBlocks(underrunLead: number): void {
    if (this.closed || this._paused || this.context.state !== 'running' || !this.wsola) return;
    const blockSamples = Math.round(this.rate * 0.25);
    const lookaheadSeconds = 0.6;
    while (!this.wsola.finished && (this.activeNodes.size === 0 || this.nextScheduleTime < this.context.currentTime + lookaheadSeconds)) {
      const blockStartInputSample = this.wsola.inputPos;
      const samples = this.wsola.pull(this.sampleSource, this.streamEnded, blockSamples);
      if (!samples) break;
      if (this.activeNodes.size === 0 && this.nextScheduleTime < this.context.currentTime - 0.005) {
        this.anchorMediaTime = blockStartInputSample / this.rate;
        this.anchorContextTime = this.context.currentTime + underrunLead;
        this.nextScheduleTime = this.anchorContextTime;
      }
      const buffer = this.context.createBuffer(1, samples.length, this.rate);
      buffer.getChannelData(0).set(samples);
      const node = this.context.createBufferSource();
      node.buffer = buffer;
      node.playbackRate.value = 1;
      node.connect(this.gain);
      const generation = this.scheduleGeneration;
      this.activeNodes.add(node);
      node.onended = () => {
        this.activeNodes.delete(node);
        try { node.disconnect(); } catch { /* Ignore. */ }
        if (generation !== this.scheduleGeneration) return;
        this.scheduleWsolaBlocks(0.05);
      };
      const when = Math.max(this.context.currentTime, this.nextScheduleTime);
      node.start(when);
      this.nextScheduleTime = when + buffer.duration;
      if (!this.hasStartedPlayback) {
        this.hasStartedPlayback = true;
        this.onFirstStart();
      }
    }
    this.checkEnded();
  }

  private schedulePendingChunks(underrunLead: number): void {
    if (this.closed || this._paused || this.context.state !== 'running') return;
    while (this.scheduledChunkIndex < this.chunks.length) {
      const chunk = this.chunks[this.scheduledChunkIndex];
      const chunkStart = chunk.startSample / this.rate;
      const offset = Math.max(0, this.anchorMediaTime - chunkStart);
      if (offset >= chunk.buffer.duration - 1e-6) {
        this.scheduledChunkIndex++;
        continue;
      }
      const nodeMediaStart = chunkStart + offset;
      let when = this.anchorContextTime + (nodeMediaStart - this.anchorMediaTime) / this._playbackRate;
      // Network stall between chunks: re-anchor to current audio time with a brief jitter lead.
      if (this.activeNodes.size === 0 && when < this.context.currentTime - 0.005) {
        this.anchorMediaTime = nodeMediaStart;
        this.anchorContextTime = this.context.currentTime + underrunLead;
        when = this.anchorContextTime;
      }
      const node = this.context.createBufferSource();
      node.buffer = chunk.buffer;
      node.playbackRate.value = this._playbackRate;
      node.connect(this.gain);
      const generation = this.scheduleGeneration;
      this.activeNodes.add(node);
      node.onended = () => {
        this.activeNodes.delete(node);
        try { node.disconnect(); } catch { /* Ignore. */ }
        if (generation !== this.scheduleGeneration) return;
        this.checkEnded();
      };
      node.start(Math.max(this.context.currentTime, when), offset);
      if (!this.hasStartedPlayback) {
        this.hasStartedPlayback = true;
        this.onFirstStart();
      }
      this.scheduledChunkIndex++;
    }
    this.checkEnded();
  }

  private checkEnded(): void {
    if (this.closed || this._paused || !this.streamEnded) return;
    const drained = this.wsola ? this.wsola.finished : this.scheduledChunkIndex >= this.chunks.length;
    if (this.activeNodes.size === 0 && drained) {
      this.finishPlayback();
    }
  }

  private finishPlayback(): void {
    this.stopScheduledNodes();
    this.stopTimeUpdates();
    this.position = this.receivedDuration;
    this._paused = true;
    this._ended = true;
    this.playGeneration++;
    if (!this.closed && this.context.state === 'running') {
      void this.context.suspend().catch(() => {});
    }
    this.dispatchEvent(new Event('timeupdate'));
    this.dispatchEvent(new Event('ended'));
    this.onEndedCallback();
  }
}

function pcmPlayer(rate: number, volume: number, signal?: AbortSignal, scope?: SpeechScope, timing?: SpeechTimingContext): Player {
  const contextStartedAt = performance.now();
  let playbackLogged = false;
  let started = false;
  let closed = false;
  let settled = false;
  let carry: number | undefined;
  let pausedByRecording = false;
  let initialPlayHandled = false;
  let stopObserving: (() => void) | undefined;
  let finish = () => {}, fail = (_error: unknown) => {};
  const finished = new Promise<void>((resolve, reject) => {
    finish = () => { if (!settled) { settled = true; signal?.removeEventListener('abort', abort); resolve(); } };
    fail = error => { if (!settled) { settled = true; signal?.removeEventListener('abort', abort); reject(error); } };
  });
  void finished.catch(() => {});

  const audio = new PcmAudio(
    rate,
    volume,
    () => {
      if (playbackLogged) return;
      playbackLogged = true;
      console.info('[speech-timing] playback-start', {
        ...(timing ? { id: timing.id, provider: timing.provider, mode: timing.mode } : { mode: 'stream' }),
        startMs: Math.round(performance.now() - (timing?.startedAt ?? contextStartedAt)),
      });
    },
    () => finish(),
  );
  applySavedSpeechRate(audio);

  const onPlay = () => { pausedByRecording = false; };
  audio.addEventListener('play', onPlay);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    stopObserving?.();
    stopObserving = undefined;
    audio.removeEventListener('play', onPlay);
    audio.dispose();
  };

  const abort = () => {
    clearActiveSpeech(audio, scope);
    cleanup();
    fail(new DOMException('Озвучка отменена', 'AbortError'));
  };

  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });

  return {
    push(chunk) {
      if (closed) return;
      let bytes = chunk;
      // A chunk may split a 16-bit sample; its odd byte opens the next chunk.
      if (carry !== undefined) { bytes = new Uint8Array(chunk.length + 1); bytes[0] = carry; bytes.set(chunk, 1); carry = undefined; }
      if (bytes.length % 2) { carry = bytes[bytes.length - 1]; bytes = bytes.subarray(0, bytes.length - 1); }
      if (!audio.appendSamples(bytes)) return;
      if (!started) {
        started = true;
        // The overlay controls this player: pause, ±5 s, speed, and progress bar.
        setActiveSpeech(audio, cleanup, scope);
        // Another speech is playing: this one waits ready and starts when the user plays it.
        if (isOtherSpeechPlaying(scope)) audio.dataset.userPaused = 'true';
        stopObserving = observeRecordingResource(recording => {
          if (closed) return;
          if (recording) {
            if (!audio.paused || (!initialPlayHandled && !isUserPaused(audio))) {
              pausedByRecording = true;
              if (!audio.paused) audio.pause();
            }
            initialPlayHandled = true;
          } else {
            const shouldStart = !initialPlayHandled && !isUserPaused(audio);
            initialPlayHandled = true;
            if ((pausedByRecording || shouldStart) && !isUserPaused(audio) && !audio.ended) {
              pausedByRecording = false;
              void audio.play().catch(error => {
                if (!settled) fail(error);
              });
            }
          }
        });
      }
    },
    end() {
      audio.markStreamEnded();
      if (!started) { cleanup(); finish(); }
      return finished;
    },
    stop() {
      clearActiveSpeech(audio, scope);
      cleanup();
      finish();
    },
  };
}

export interface StreamSink { mp3(chunk: Uint8Array): void; pcm(chunk: Uint8Array, rate: number): void; mark(mark: SpeechMark): void }

/** Runs `produce`, playing each chunk it hands over; returns its whole audio once played.
 * `onAudio` gets the whole audio as soon as it is synthesized, before the playback ends. */
export async function streamAndPlay(volume: number, signal: AbortSignal | undefined,
  produce: (sink: StreamSink) => Promise<Blob>, onAudio?: (audio: Blob) => void, scope?: SpeechScope, timing?: SpeechTimingContext): Promise<Blob> {
  let player: Player | undefined;
  resetSpeechMarks(scope);
  const startedAt = timing?.startedAt ?? performance.now();
  const logBase = timing ? { id: timing.id, provider: timing.provider, mode: timing.mode } : { mode: 'stream' as const };
  let firstChunkLogged = false;
  let firstMarkLogged = false;
  let markCount = 0;
  // What has been received, kept even if the speech is cut off: the history can play that part.
  const received: Uint8Array[] = [];
  const sink: StreamSink = {
    mark: mark => {
      markCount++;
      if (!firstMarkLogged) {
        firstMarkLogged = true;
        console.info('[speech-timing] first-mark', { ...logBase, ms: Math.round(performance.now() - startedAt), kind: mark.kind });
      }
      addSpeechMark(mark, scope);
    },
    mp3: chunk => {
      if (!firstChunkLogged) {
        firstChunkLogged = true;
        console.info('[speech-timing] first-chunk', { ...logBase, format: 'mp3', ttfaMs: Math.round(performance.now() - startedAt), bytes: chunk.length });
      }
      received.push(chunk);
      (player ??= mp3Player(volume, signal, scope, timing)).push(chunk);
    },
    pcm: (chunk, rate) => {
      if (!firstChunkLogged) {
        firstChunkLogged = true;
        console.info('[speech-timing] first-chunk', { ...logBase, format: 'pcm', ttfaMs: Math.round(performance.now() - startedAt), bytes: chunk.length, rate });
      }
      (player ??= pcmPlayer(rate, volume, signal, scope, timing)).push(chunk);
    },
  };
  try {
    const audio = await produce(sink);
    finishSpeechLoading(scope);
    console.info('[speech-timing] loaded', { ...logBase, loadMs: Math.round(performance.now() - startedAt), bytes: audio.size, marks: markCount });
    onAudio?.(audio);
    await player?.end();
    return audio;
  } catch (error) {
    player?.stop();
    if (received.length) onAudio?.(new Blob(received as BlobPart[], { type: 'audio/mpeg' }));
    resetSpeechMarks(scope);
    finishSpeechLoading(scope);
    if (signal?.aborted || error instanceof StreamingSpeechError) throw error;
    throw new StreamingSpeechError(error instanceof Error ? error.message : String(error), !!player);
  }
}
