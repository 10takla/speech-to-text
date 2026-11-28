import type { ScenarioStep } from './scenario';
import { normalizeSpeechProviders, speechConfigurationError, type ElevenSpeechSettings, type GeminiSpeechSettings, type SpeechProviderSettings, type SupertonicSpeechSettings } from './speech-provider-settings';
import { synthesizeSystemSpeech, playSpeechAudio, type SpeechTimingContext } from './system-speech';
import { piperFetch } from './piper-http';
import { supertonicFetch } from './supertonic-http';
import { createProviderFetch } from './parallel-runs/provider-fetch';
import { speakEdgeSpeech, synthesizeEdgeSpeech } from './edge-speech';
import { canStreamMp3, streamAndPlay } from './streaming-playback';
import type { SpeechMark, SpeechScope } from './speech-playback-control';
import { fetchDeepgramSpeechCatalog, streamDeepgramSpeech } from './deepgram/speech';


export interface SpeechVoice { id: string; name: string; language?: string; model?: string; speakers?: { id: number; name: string }[]; defaults?: Record<string, number> }
export interface SpeechModel { id: string; name: string; languages?: { id: string; name: string }[]; style?: boolean; speakerBoost?: boolean }
export interface SpeechCatalog { models: SpeechModel[]; voices: SpeechVoice[]; notice?: string }
type Json = Record<string, any>;
const object = (value: unknown): Json => value && typeof value === 'object' ? value as Json : {};
const array = (value: unknown): Json[] => Array.isArray(value) ? value.map(object) : [];
const geminiBase = 'https://generativelanguage.googleapis.com/v1beta';
const elevenBase = 'https://api.elevenlabs.io';
export type PiperTransport = typeof piperFetch;
export type SupertonicTransport = typeof supertonicFetch;

async function checked(response: Response, provider: string, secret = ''): Promise<Response> {
  if (response.ok) return response;
  const body = object(await response.json().catch(() => ({})));
  let message = body.error?.message ?? body.detail?.message ?? body.error ?? body.detail;
  if (typeof message !== 'string') message = `HTTP ${response.status}`;
  if (secret) message = message.split(secret).join('[ключ скрыт]');
  throw new Error(`${provider} (${response.status}): ${message}`);
}

async function json(fetcher: typeof fetch, url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<any> {
  const response = await fetcher(url, { headers, signal });
  await checked(response, url.includes('elevenlabs') ? 'ElevenLabs' : 'Gemini TTS', Object.values(headers)[0]);
  return response.json();
}

export async function fetchSpeechCatalog(provider: 'gemini' | 'elevenlabs' | 'piper' | 'supertonic' | 'deepgram', settings: SpeechProviderSettings,
  signal?: AbortSignal, fetcher?: typeof fetch, piper: PiperTransport = piperFetch, supertonic: SupertonicTransport = supertonicFetch): Promise<SpeechCatalog> {
  signal = requestSignal(signal, 20_000);
  if (provider === 'piper') {
    const response = await piper(settings.piper.url, 'voices', undefined, signal);
    await checked(response, 'Piper');
    return { models: [], voices: parsePiperVoices(await response.json()) };
  }
  if (provider === 'supertonic') {
    const response = await supertonic(settings.supertonic.url, 'v1/styles', undefined, signal);
    await checked(response, 'Supertonic');
    return { models: [], voices: parseSupertonicStyles(await response.json()) };
  }
  if (provider === 'deepgram') {
    return fetchDeepgramSpeechCatalog(settings.deepgram.apiKey, signal, fetcher);
  }
  const http = fetcher ?? fetch;
  const key = settings[provider].apiKey.trim();
  if (!key) throw new Error('Укажите API-ключ.');
  if (provider === 'elevenlabs') {
    const headers = { 'xi-api-key': key };
    const modelsBody = await json(http, `${elevenBase}/v1/models`, headers, signal);
    const voices: SpeechVoice[] = [];
    let next = '';
    const seen = new Set<string>();
    do {
      const query = new URLSearchParams({ page_size: '100' });
      if (next) query.set('next_page_token', next);
      const body = object(await json(http, `${elevenBase}/v2/voices?${query}`, headers, signal));
      for (const voice of array(body.voices)) if (typeof voice.voice_id === 'string') {
        voices.push({ id: voice.voice_id, name: voice.name || voice.voice_id, language: voice.labels?.language });
      }
      next = typeof body.next_page_token === 'string' ? body.next_page_token : '';
      if (next && seen.has(next)) throw new Error('ElevenLabs вернул повторную страницу голосов.');
      seen.add(next);
    } while (next);
    return { voices, models: array(modelsBody).filter(model => model.can_do_text_to_speech === true && typeof model.model_id === 'string')
      .map(model => ({ id: model.model_id, name: model.name || model.model_id,
        style: model.can_use_style === true, speakerBoost: model.can_use_speaker_boost === true,
        languages: array(model.languages).map(language => ({ id: language.language_id, name: language.name })) })) };
  }
  const headers = { 'x-goog-api-key': key };
  const models: SpeechModel[] = [];
  let next = '';
  const seen = new Set<string>();
  do {
    const query = new URLSearchParams();
    if (next) query.set('pageToken', next);
    const body = object(await json(http, `${geminiBase}/models?${query}`, headers, signal));
    for (const model of array(body.models)) {
      // Flash TTS has a free tier; Pro TTS is paid and is not offered here.
      if (typeof model.name !== 'string' || !/tts/i.test(model.name) || !/flash/i.test(model.name)) continue;
      if (!Array.isArray(model.supportedGenerationMethods) || !model.supportedGenerationMethods.includes('generateContent')) continue;
      models.push({ id: model.name.replace(/^models\//, ''), name: model.displayName || model.name });
    }
    next = typeof body.nextPageToken === 'string' ? body.nextPageToken : '';
    if (next && seen.has(next)) throw new Error('Gemini вернул повторную страницу моделей.');
    seen.add(next);
  } while (next);
  const voices: SpeechVoice[] = [];
  next = '';
  seen.clear();
  do {
    const query = new URLSearchParams({ page_size: '100', type: 'prebuilt' });
    if (next) query.set('page_token', next);
    const response = await http(`${geminiBase}/voices?${query}`, { headers, signal });
    // Older Gemini deployments have no voice discovery endpoint; these built-in voices are documented.
    if (response.status === 404 || response.status === 501) {
      return { models, voices: ['Kore', 'Puck', 'Charon', 'Aoede', 'Fenrir', 'Leda', 'Orus', 'Zephyr'].map(id => ({ id, name: id })),
        notice: 'API не сообщает голоса: использован список встроенных голосов из документации.' };
    }
    await checked(response, 'Gemini TTS', key);
    const body = object(await response.json());
    for (const voice of array(body.voices)) if (typeof voice.id === 'string') {
      voices.push({ id: voice.id, name: voice.display_name || voice.displayName || voice.id, language: voice.language_code });
    }
    next = typeof body.next_page_token === 'string' ? body.next_page_token : '';
    if (next && seen.has(next)) throw new Error('Gemini вернул повторную страницу голосов.');
    seen.add(next);
  } while (next);
  return { models, voices };
}

export function parsePiperVoices(body: unknown): SpeechVoice[] {
  return Object.entries(object(body)).map(([id, entry]) => {
    const config = object(entry);
    const count = Number.isInteger(config.num_speakers) && config.num_speakers > 0 ? Math.min(config.num_speakers, 10000) : 1;
    const speakerNames = new Map(Object.entries(object(config.speaker_id_map)).map(([name, value]) => [value, name]));
    return { id, name: id, language: config.language?.code || config.espeak?.voice,
      speakers: Array.from({ length: count }, (_, index) => ({ id: index, name: speakerNames.get(index) ?? `Голос ${index + 1}` })),
      defaults: object(config.inference) as Record<string, number> };
  }).sort((left, right) => left.id.localeCompare(right.id));
}

export function parseSupertonicStyles(body: unknown): SpeechVoice[] {
  const raw = Array.isArray(body) ? body : Array.isArray(object(body).styles) ? (object(body).styles as unknown[]) : [];
  const voices: SpeechVoice[] = [];
  for (const entry of raw) {
    const id = typeof entry === 'string' ? entry.trim() : typeof object(entry).name === 'string' ? String(object(entry).name).trim() : '';
    if (!id) continue;
    const kind = typeof entry === 'object' && entry !== null && typeof object(entry).kind === 'string' ? String(object(entry).kind) : '';
    const label = /^F\d+$/.test(id) ? `${id} · женский`
      : /^M\d+$/.test(id) ? `${id} · мужской`
      : kind && kind !== 'builtin' ? `${id} · ${kind}` : id;
    voices.push({ id, name: label });
  }
  return voices;
}

export async function fetchPiperDownloads(url: string, signal?: AbortSignal): Promise<SpeechVoice[]> {
  const response = await piperFetch(url, 'all-voices', undefined, requestSignal(signal, 30_000));
  await checked(response, 'Piper');
  return parsePiperVoices(await response.json());
}

export async function downloadPiperVoice(url: string, voice: string, signal?: AbortSignal): Promise<void> {
  const response = await piperFetch(url, 'download', { voice }, requestSignal(signal, 180_000));
  await checked(response, 'Piper');
}

function requestSignal(signal: AbortSignal | undefined, timeout: number) {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
}

const pcmRate = (mime: string) => Number(/rate=(\d+)/i.exec(mime)?.[1] ?? 24000);
const base64Bytes = (data: string) => Uint8Array.from(atob(data), char => char.charCodeAt(0));

export function audioFromBase64(data: string, mime: string): Blob {
  const bytes = base64Bytes(data);
  return /audio\/(?:l16|pcm)/i.test(mime) ? pcmToWav(bytes, pcmRate(mime)) : new Blob([bytes], { type: mime || 'audio/wav' });
}

// 16-bit mono PCM in a WAV container.
function pcmToWav(bytes: Uint8Array, rate: number): Blob {
  {
    const buffer = new ArrayBuffer(44 + bytes.length), view = new DataView(buffer);
    const write = (offset: number, text: string) => [...text].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
    write(0, 'RIFF'); view.setUint32(4, 36 + bytes.length, true); write(8, 'WAVE'); write(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    write(36, 'data'); view.setUint32(40, bytes.length, true); new Uint8Array(buffer, 44).set(bytes);
    return new Blob([buffer], { type: 'audio/wav' });
  }
}

const geminiVersion = (model: string) => {
  const match = /^gemini-(\d+)\.(\d+)/.exec(model);
  return match ? [+match[1], +match[2]] as const : undefined;
};
// Gemini 3.8+ speaks only through the Interactions API.
const geminiInteractions = (model: string) => {
  const version = geminiVersion(model);
  return !!version && (version[0] > 3 || (version[0] === 3 && version[1] >= 8));
};
// Measured: 3.1 Flash TTS (streamGenerateContent) and 3.8 Flash TTS (Interactions API,
// step.delta events) stream PCM; 2.5 Flash TTS sends the whole audio in one chunk at the end.
const geminiStreams = (model: string) => (geminiVersion(model)?.[0] ?? 0) >= 3;

/** The step's speech has its own player in the overlay (streamed MP3 or PCM): it needs no turn in the playback queue. */
export function speechHasOwnPlayer(step: Pick<ScenarioStep, 'speechProvider' | 'speechProviders'>): boolean {
  return speechStreams(step);
}

/** Whether the step's speech plays while it is synthesized. */
export function speechStreams(step: Pick<ScenarioStep, 'speechProvider' | 'speechProviders'>): boolean {
  const provider = step.speechProvider ?? 'system';
  if (provider === 'deepgram' || provider === 'supertonic') return true;
  if (provider === 'edge' || provider === 'elevenlabs') return canStreamMp3();
  return provider === 'gemini' && geminiStreams(normalizeSpeechProviders(step.speechProviders).gemini.model);
}

function elevenRequest(config: ElevenSpeechSettings, text: string, signal: AbortSignal, accept = 'audio/mpeg'): RequestInit {
  return {
    method: 'POST', signal, headers: { 'xi-api-key': config.apiKey.trim(), 'Content-Type': 'application/json', Accept: accept },
    body: JSON.stringify({ text, model_id: config.model, ...(config.language && !config.model.includes('multilingual_v2') ? { language_code: config.language } : {}),
      voice_settings: { stability: config.stability, similarity_boost: config.similarity,
        ...(config.canUseStyle ? { style: config.style } : {}), speed: config.speed,
        ...(config.canUseSpeakerBoost ? { use_speaker_boost: config.speakerBoost } : {}) } }),
  };
}

function geminiInteraction(config: GeminiSpeechSettings, text: string) {
  return {
    model: config.model, input: [{ type: 'user_input', content: [{ type: 'text', text,
      ...(config.style ? { annotations: [{ type: 'speech_metadata', style: config.style }] } : {}) }] }],
    response_format: { type: 'audio' }, generation_config: { speech_config: [{ voice: config.voice }] },
  };
}

function geminiContent(config: GeminiSpeechSettings, text: string) {
  return {
    contents: [{ parts: [{ text: config.style ? `${config.style}\n\nПроизнеси только следующий текст:\n${text}` : text }] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: config.voice } } } },
  };
}

// Reads a response body chunk by chunk.
async function readBody(response: Response, onChunk: (chunk: Uint8Array) => void): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) { onChunk(new Uint8Array(await response.arrayBuffer())); return; }
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    if (value?.length) onChunk(value);
  }
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const SENTENCE_END = /[.!?…]/;
const SENTENCE_CLOSE = /["'»”’)\]]/;

interface TimedChar { ch: string; from: number; to: number }

// Converts ElevenLabs character alignment chunks into WordBoundary and SentenceBoundary marks.
function createElevenAlignmentTracker(onMark: (mark: SpeechMark) => void) {
  let word: TimedChar[] = [];
  let sentence: TimedChar[] = [];
  let pendingSentenceEnd = false;
  let lastEnd = 0;

  const emitWord = () => {
    let start = 0, end = word.length;
    while (start < end && !WORD_CHAR.test(word[start].ch)) start++;
    while (end > start && !WORD_CHAR.test(word[end - 1].ch)) end--;
    if (end > start) {
      const text = word.slice(start, end).map(item => item.ch).join('');
      const from = word[start].from;
      const to = Math.max(from, word[end - 1].to);
      onMark({ kind: 'WordBoundary', text, from, to });
    }
    word = [];
  };

  const emitSentence = () => {
    let start = 0, end = sentence.length;
    while (start < end && /^\s+$/.test(sentence[start].ch)) start++;
    while (end > start && /^\s+$/.test(sentence[end - 1].ch)) end--;
    if (end > start) {
      const text = sentence.slice(start, end).map(item => item.ch).join('');
      const from = sentence[start].from;
      const to = Math.max(from, sentence[end - 1].to);
      onMark({ kind: 'SentenceBoundary', text, from, to });
    }
    sentence = [];
    pendingSentenceEnd = false;
  };

  const push = (alignment: unknown) => {
    const data = object(alignment);
    const chars = Array.isArray(data.characters) ? data.characters : [];
    const starts = Array.isArray(data.character_start_times_seconds) ? data.character_start_times_seconds : [];
    const ends = Array.isArray(data.character_end_times_seconds) ? data.character_end_times_seconds : [];
    const count = Math.min(chars.length, starts.length, ends.length);
    if (!count) return;
    let firstStart: number | undefined;
    for (let i = 0; i < count; i++) {
      const value = Number(starts[i]);
      if (Number.isFinite(value)) { firstStart = value; break; }
    }
    // Cumulative timestamps are expected; if a chunk resets to 0, offset by the previous end.
    const offset = firstStart !== undefined && lastEnd > 0.05 && firstStart + 0.05 < lastEnd ? lastEnd : 0;
    for (let i = 0; i < count; i++) {
      const ch = typeof chars[i] === 'string' ? chars[i] : '';
      const rawFrom = Number(starts[i]), rawTo = Number(ends[i]);
      if (!ch || !Number.isFinite(rawFrom) || !Number.isFinite(rawTo)) continue;
      const from = rawFrom + offset;
      const to = Math.max(from, rawTo + offset);
      if (to > lastEnd) lastEnd = to;
      if (/[\r\n]/.test(ch)) {
        emitWord();
        emitSentence();
        continue;
      }
      if (/^\s+$/.test(ch)) {
        emitWord();
        if (pendingSentenceEnd) emitSentence();
        else if (sentence.length) sentence.push({ ch, from, to });
        continue;
      }
      const item: TimedChar = { ch, from, to };
      word.push(item);
      sentence.push(item);
      if (SENTENCE_END.test(ch)) pendingSentenceEnd = true;
      else if (pendingSentenceEnd && !SENTENCE_CLOSE.test(ch)) pendingSentenceEnd = false;
    }
  };

  const flush = () => { emitWord(); emitSentence(); };
  return { push, flush };
}

export async function streamElevenSpeech(config: ElevenSpeechSettings, text: string, signal: AbortSignal | undefined,
  fetcher: typeof fetch, onChunk: (chunk: Uint8Array) => void, onMark?: (mark: SpeechMark) => void): Promise<Blob> {
  const response = await fetcher(`${elevenBase}/v1/text-to-speech/${encodeURIComponent(config.voice)}/stream/with-timestamps?output_format=mp3_44100_128`,
    elevenRequest(config, text, requestSignal(signal, 120_000), 'application/json'));
  await checked(response, 'ElevenLabs', config.apiKey.trim());
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  const tracker = onMark ? createElevenAlignmentTracker(onMark) : undefined;
  let pending = '';
  const handle = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const body = object(JSON.parse(trimmed));
    if (typeof body.audio_base64 === 'string' && body.audio_base64) {
      const bytes = base64Bytes(body.audio_base64);
      if (bytes.length) { chunks.push(bytes); onChunk(bytes); }
    }
    if (tracker && body.alignment) tracker.push(body.alignment);
  };
  await readBody(response, chunk => {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? '';
    lines.forEach(handle);
  });
  handle(pending + decoder.decode());
  tracker?.flush();
  if (!chunks.length) throw new Error('ElevenLabs вернул пустое аудио.');
  return new Blob(chunks as BlobPart[], { type: 'audio/mpeg' });
}

// Server-sent events of streamGenerateContent: each carries a piece of 16-bit PCM.
export async function streamGeminiSpeech(config: GeminiSpeechSettings, text: string, signal: AbortSignal | undefined,
  fetcher: typeof fetch, onPcm: (chunk: Uint8Array, rate: number) => void): Promise<Blob> {
  const interactions = geminiInteractions(config.model);
  const response = await fetcher(interactions ? `${geminiBase}/interactions?alt=sse`
    : `${geminiBase}/models/${encodeURIComponent(config.model)}:streamGenerateContent?alt=sse`, {
    method: 'POST', signal: requestSignal(signal, 120_000),
    headers: { 'x-goog-api-key': config.apiKey.trim(), 'Content-Type': 'application/json' },
    body: JSON.stringify(interactions ? { ...geminiInteraction(config, text), stream: true } : geminiContent(config, text)),
  });
  await checked(response, 'Gemini TTS', config.apiKey.trim());
  const decoder = new TextDecoder();
  const pieces: Uint8Array[] = [];
  let pending = '', rate = 24000;
  const handle = (event: string) => {
    const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('');
    // The Interactions API closes its stream with "[DONE]".
    if (!data.trim() || data.trim() === '[DONE]') return;
    const body = object(JSON.parse(data));
    if (body.error) throw new Error(`Gemini TTS: ${object(body.error).message ?? 'ошибка потока'}`);
    const add = (data: unknown, sampleRate: number) => {
      if (typeof data !== 'string' || !data) return;
      rate = sampleRate;
      const bytes = base64Bytes(data);
      pieces.push(bytes); onPcm(bytes, rate);
    };
    // Interactions API: audio arrives in step.delta events.
    const delta = object(body.delta);
    if (body.event_type === 'step.delta' && delta.type === 'audio') add(delta.data, Number(delta.sample_rate) || pcmRate(String(delta.mime_type ?? '')));
    for (const part of array(body.candidates).slice(0, 1).flatMap(item => array(item.content?.parts))) {
      const inline = object(part.inlineData ?? part.inline_data);
      add(inline.data, pcmRate(String(inline.mimeType ?? inline.mime_type ?? '')));
    }
  };
  await readBody(response, chunk => {
    pending += decoder.decode(chunk, { stream: true });
    const events = pending.split(/\r?\n\r?\n/);
    pending = events.pop() ?? '';
    events.forEach(handle);
  });
  handle(pending + decoder.decode());
  if (!pieces.length) throw new Error('Gemini TTS не вернул аудио. Обновите модели и проверьте квоту.');
  const joined = new Uint8Array(pieces.reduce((size, piece) => size + piece.length, 0));
  pieces.reduce((offset, piece) => { joined.set(piece, offset); return offset + piece.length; }, 0);
  return pcmToWav(joined, rate);
}

function extractWavPcm(wav: Uint8Array): { pcm: Uint8Array; rate: number } {
  if (wav.length < 44) throw new Error('Supertonic вернул повреждённое аудио.');
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (offset: number) => String.fromCharCode(wav[offset], wav[offset + 1], wav[offset + 2], wav[offset + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Supertonic вернул неподдерживаемый формат аудио.');
  let audioFormat = 1, channels = 1, rate = 44100, bitsPerSample = 16;
  let dataOffset = -1, dataSize = 0;
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= wav.length) {
      audioFormat = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true) || 1;
      rate = view.getUint32(body + 4, true) || 44100;
      bitsPerSample = view.getUint16(body + 14, true) || 16;
    } else if (id === 'data') {
      dataOffset = body;
      dataSize = Math.min(size, wav.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }
  if (dataOffset < 0 || dataSize <= 0) throw new Error('Supertonic вернул пустое аудио.');
  if (audioFormat === 1 && bitsPerSample === 16 && channels === 1) {
    return { pcm: wav.subarray(dataOffset, dataOffset + (dataSize & ~1)), rate };
  }
  const bytesPerSample = bitsPerSample / 8;
  const frameSize = bytesPerSample * channels;
  const frames = Math.floor(dataSize / frameSize);
  const out = new Uint8Array(frames * 2);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      const pos = dataOffset + i * frameSize + ch * bytesPerSample;
      if (audioFormat === 3 && bitsPerSample === 32) sum += view.getFloat32(pos, true);
      else if (audioFormat === 1 && bitsPerSample === 16) sum += view.getInt16(pos, true) / 32768;
    }
    const sample = Math.max(-1, Math.min(1, sum / channels));
    outView.setInt16(i * 2, sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767), true);
  }
  return { pcm: out, rate };
}

function splitSupertonicChunks(text: string, maxLength = 320): string[] {
  const chunks: string[] = [];
  const pushPiece = (piece: string) => {
    let rest = piece.trim();
    while (rest.length > maxLength) {
      let cut = rest.lastIndexOf(' ', maxLength);
      if (cut < Math.floor(maxLength / 2)) cut = maxLength;
      const head = rest.slice(0, cut).trim();
      if (head) chunks.push(head);
      rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
  };
  for (const paragraph of text.split(/\r?\n+/)) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    const sentences = trimmed.match(/[^.!?…]+(?:[.!?…]+["'»”’)\]]*|$)/g) ?? [trimmed];
    for (const sentence of sentences) pushPiece(sentence);
  }
  return chunks.length ? chunks : [text.trim()];
}

function supertonicChunkLang(configured: string, chunk: string): string {
  const lang = configured.trim();
  if (lang) return lang;
  const hasCyrillic = /[А-Яа-яЁё]/.test(chunk);
  const hasLatin = /[A-Za-z]/.test(chunk);
  if (hasCyrillic && !hasLatin) return 'ru';
  if (hasLatin && !hasCyrillic) return 'en';
  return 'na';
}

// Synthesizes sentence by sentence so audio begins immediately after the first sentence.
export async function streamSupertonicSpeech(config: SupertonicSpeechSettings, text: string, signal: AbortSignal | undefined,
  onPcm: (chunk: Uint8Array, rate: number) => void, onMark?: (mark: SpeechMark) => void, supertonic: SupertonicTransport = supertonicFetch): Promise<Blob> {
  const chunks = splitSupertonicChunks(text);
  const pieces: Uint8Array[] = [];
  let sampleRate = 44100;
  let elapsedSeconds = 0;
  for (const chunk of chunks) {
    signal?.throwIfAborted();
    const response = await supertonic(config.url, 'v1/tts', {
      text: chunk,
      voice: config.voice,
      lang: supertonicChunkLang(config.lang, chunk),
      speed: config.speed,
      ...(config.steps !== undefined ? { steps: config.steps } : {}),
      response_format: 'wav',
    }, requestSignal(signal, 120_000));
    await checked(response, 'Supertonic');
    const wav = new Uint8Array(await response.arrayBuffer());
    const { pcm, rate } = extractWavPcm(wav);
    if (!pcm.length) continue;
    sampleRate = rate;
    const duration = (pcm.length / 2) / rate;
    onMark?.({ kind: 'SentenceBoundary', text: chunk, from: elapsedSeconds, to: elapsedSeconds + duration });
    elapsedSeconds += duration;
    pieces.push(pcm);
    onPcm(pcm, rate);
  }
  if (!pieces.length) throw new Error('Supertonic вернул пустое аудио.');
  const joined = new Uint8Array(pieces.reduce((size, piece) => size + piece.length, 0));
  pieces.reduce((offset, piece) => { joined.set(piece, offset); return offset + piece.length; }, 0);
  return pcmToWav(joined, sampleRate);
}

export async function synthesizeProviderSpeech(step: ScenarioStep, text: string, signal?: AbortSignal,
  fetcher: typeof fetch = fetch, piper: PiperTransport = piperFetch, supertonic: SupertonicTransport = supertonicFetch): Promise<Blob> {
  signal?.throwIfAborted();
  if (!text.trim()) throw new Error('Нет текста для озвучки.');
  const provider = step.speechProvider ?? 'system';
  const problem = speechConfigurationError(provider, step.speechProviders);
  if (problem) throw new Error(problem);
  if (provider === 'system') return synthesizeSystemSpeech(text, signal, step.speechSettings);
  const settings = normalizeSpeechProviders(step.speechProviders);
  if (provider === 'edge') return synthesizeEdgeSpeech(text, settings.edge, signal);
  if (provider === 'supertonic') {
    return streamSupertonicSpeech(settings.supertonic, text, signal, () => {}, undefined, supertonic);
  }
  const timeoutSignal = requestSignal(signal, 120_000);
  let response: Response;
  if (provider === 'piper') {
    const config = settings.piper;
    // The server falls back to its default voice if a requested model was removed.
    // Check installed voices first so the scenario cannot silently speak with another voice.
    const catalog = await piper(config.url, 'voices', undefined, timeoutSignal);
    await checked(catalog, 'Piper');
    const voice = parsePiperVoices(await catalog.json()).find(voice => voice.id === config.voice);
    if (!voice) throw new Error('Выбранный голос Piper не загружен. Загрузите голос в настройках шага.');
    if (config.speakerId !== undefined && !voice.speakers?.some(speaker => speaker.id === config.speakerId)) {
      throw new Error('Говорящий недоступен для выбранного голоса Piper.');
    }
    response = await piper(config.url, 'synthesize', { text, voice: config.voice, speaker_id: config.speakerId,
      length_scale: config.lengthScale, noise_scale: config.noiseScale, noise_w_scale: config.noiseWScale }, timeoutSignal);
    await checked(response, 'Piper');
    const blob = await response.blob();
    if (!blob.size) throw new Error('Piper вернул пустое аудио.');
    return new Blob([blob], { type: 'audio/wav' });
  }
  if (provider === 'elevenlabs') {
    const config = settings.elevenlabs;
    response = await fetcher(`${elevenBase}/v1/text-to-speech/${encodeURIComponent(config.voice)}?output_format=mp3_44100_128`,
      elevenRequest(config, text, timeoutSignal));
    await checked(response, 'ElevenLabs', config.apiKey.trim());
    const blob = await response.blob();
    if (!blob.size) throw new Error('ElevenLabs вернул пустое аудио.');
    return new Blob([blob], { type: 'audio/mpeg' });
  }
  if (provider === 'deepgram') {
    return streamDeepgramSpeech(settings.deepgram, text, signal, () => {});
  }
  const config = settings.gemini;
  const interactions = geminiInteractions(config.model);
  response = await fetcher(interactions ? `${geminiBase}/interactions` : `${geminiBase}/models/${encodeURIComponent(config.model)}:generateContent`, {
    method: 'POST', signal: timeoutSignal, headers: { 'x-goog-api-key': config.apiKey.trim(), 'Content-Type': 'application/json' },
    body: JSON.stringify(interactions ? geminiInteraction(config, text) : geminiContent(config, text)),
  });
  await checked(response, 'Gemini TTS', config.apiKey.trim());
  const body = object(await response.json());
  const parts = interactions
    ? array(body.steps).filter(item => item.type === 'model_output').flatMap(item => array(item.content)).filter(item => item.type === 'audio')
    : array(body.candidates).slice(0, 1).flatMap(item => array(item.content?.parts)).map(item => object(item.inlineData ?? item.inline_data));
  const audio = parts.filter(item => typeof item.data === 'string' && item.data).map(item => audioFromBase64(item.data, item.mimeType ?? item.mime_type ?? 'audio/wav'));
  if (!audio.length) throw new Error('Gemini TTS не вернул аудио. Обновите модели и проверьте квоту.');
  if (audio.length > 1) throw new Error('Gemini TTS вернул несколько аудиофайлов. Сократите текст шага.');
  signal?.throwIfAborted();
  return audio[0];
}

let nextSpeechId = 1;

function startSpeechTiming(provider: string, mode: 'stream' | 'buffered', text: string): SpeechTimingContext {
  const timing: SpeechTimingContext = { id: nextSpeechId++, provider, mode, startedAt: performance.now() };
  console.info('[speech-timing] start', { id: timing.id, provider, mode, chars: text.trim().length });
  return timing;
}

function logSpeechFailure(timing: SpeechTimingContext, signal: AbortSignal | undefined, error: unknown, extra?: Record<string, unknown>): void {
  const cancelled = signal?.aborted || (error instanceof DOMException && error.name === 'AbortError');
  const elapsedMs = Math.round(performance.now() - timing.startedAt);
  if (cancelled) {
    console.info('[speech-timing] cancelled', { id: timing.id, provider: timing.provider, mode: timing.mode, elapsedMs, ...extra });
  } else {
    console.warn('[speech-timing] error', {
      id: timing.id, provider: timing.provider, mode: timing.mode, elapsedMs,
      error: error instanceof Error ? error.message : String(error), ...extra,
    });
  }
}

export function createSpeechProvider(step: ScenarioStep, onWaiting?: (waiting: boolean) => void, scope?: SpeechScope) {
  const snapshot = structuredClone(step);
  const limitedFetch = createProviderFetch(fetch, onWaiting);
  const edge = normalizeSpeechProviders(snapshot.speechProviders).edge;
  const provider = snapshot.speechProvider ?? 'system';
  let currentTiming: SpeechTimingContext | undefined;
  return {
    synthesize: async (text: string, signal?: AbortSignal) => {
      const timing = startSpeechTiming(provider, 'buffered', text);
      currentTiming = timing;
      try {
        const audio = await synthesizeProviderSpeech(snapshot, text, signal, limitedFetch);
        console.info('[speech-timing] loaded', {
          id: timing.id, provider, mode: 'buffered',
          loadMs: Math.round(performance.now() - timing.startedAt), bytes: audio.size,
        });
        return audio;
      } catch (error) {
        currentTiming = undefined;
        logSpeechFailure(timing, signal, error, { stage: 'synthesize' });
        throw error;
      }
    },
    // Streaming configurations play while the audio arrives.
    speak: !speechStreams(snapshot) ? undefined : async (text: string, signal?: AbortSignal, onAudio?: (audio: Blob) => void) => {
      signal?.throwIfAborted();
      if (!text.trim()) throw new Error('Нет текста для озвучки.');
      const problem = speechConfigurationError(snapshot.speechProvider, snapshot.speechProviders);
      if (problem) throw new Error(problem);
      const settings = normalizeSpeechProviders(snapshot.speechProviders);
      const timing = startSpeechTiming(provider, 'stream', text);
      try {
        const audio = snapshot.speechProvider === 'gemini'
          ? await streamAndPlay(settings.gemini.volume, signal, sink => streamGeminiSpeech(settings.gemini, text, signal, limitedFetch, sink.pcm), onAudio, scope, timing)
          : snapshot.speechProvider === 'elevenlabs'
            ? await streamAndPlay(settings.elevenlabs.volume, signal, sink => streamElevenSpeech(settings.elevenlabs, text, signal, limitedFetch, sink.mp3, sink.mark), onAudio, scope, timing)
            : snapshot.speechProvider === 'deepgram'
              ? await streamAndPlay(settings.deepgram.volume, signal, sink => streamDeepgramSpeech(settings.deepgram, text, signal, sink.pcm, undefined, sink.mark), onAudio, scope, timing)
              : snapshot.speechProvider === 'supertonic'
                ? await streamAndPlay(settings.supertonic.volume, signal, sink => streamSupertonicSpeech(settings.supertonic, text, signal, sink.pcm, sink.mark), onAudio, scope, timing)
                // Only the chosen provider speaks: a failure is the step's error, no other voice replaces it.
                : await speakEdgeSpeech(text, edge, signal, onAudio, scope, timing);
        console.info('[speech-timing] complete', {
          id: timing.id, provider, mode: 'stream',
          totalMs: Math.round(performance.now() - timing.startedAt), bytes: audio.size,
        });
        return audio;
      } catch (error) {
        logSpeechFailure(timing, signal, error);
        throw error;
      }
    },
    play: async (audio: Blob, signal?: AbortSignal) => {
      const timing = currentTiming;
      currentTiming = undefined;
      const playStartedAt = performance.now();
      const volume = provider === 'system' || provider === 'none' ? undefined : normalizeSpeechProviders(snapshot.speechProviders)[provider].volume;
      try {
        await playSpeechAudio(audio, signal, volume === undefined ? snapshot.speechSettings : { voiceId: '', language: '', rate: 1, pitch: 1, volume }, timing);
        console.info('[speech-timing] complete', {
          ...(timing ? { id: timing.id, totalMs: Math.round(performance.now() - timing.startedAt) } : {}),
          provider, mode: 'buffered', playbackMs: Math.round(performance.now() - playStartedAt), bytes: audio.size,
        });
      } catch (error) {
        if (timing) logSpeechFailure(timing, signal, error, { stage: 'play', playbackMs: Math.round(performance.now() - playStartedAt) });
        throw error;
      }
    },
  };
}
