import type { SpeechMark } from '../speech-playback-control';
import type { DeepgramSpeechSettings } from '../speech-provider-settings';
import { deepgramRequest, readDeepgramError } from './http';

export interface DeepgramSpeechVoice {
  id: string;
  name: string;
  language?: string;
  model: string;
}

export interface DeepgramSpeechModel {
  id: string;
  name: string;
}

export interface DeepgramSpeechCatalog {
  models: DeepgramSpeechModel[];
  voices: DeepgramSpeechVoice[];
  notice?: string;
}

export type DeepgramWebSocketFactory = (url: string, protocols: string[]) => WebSocket;

export const DEEPGRAM_TTS_SAMPLE_RATE = 24000;
const DEEPGRAM_SPEAK_CHUNK_LIMIT = 1500;
const WS_CONNECT_TIMEOUT_MS = 15_000;
const WS_IDLE_TIMEOUT_MS = 30_000;
const WS_OPEN = 1;

interface DeepgramModelsPayload {
  tts?: Array<{
    name?: unknown;
    canonical_name?: unknown;
    architecture?: unknown;
    languages?: unknown;
    metadata?: {
      accent?: unknown;
      tags?: unknown;
    };
  }>;
}

// Documented Flux TTS voices (https://developers.deepgram.com/docs/flux-tts/voices).
// Used when GET /v1/models does not yet return Flux TTS entries.
// Format per language: [lang, entries] where each entry is "slug:gender[:note]".
const DOCUMENTED_FLUX_BY_LANG: readonly [string, string][] = [
  ['ru', 'natalia:f olga:f polina:f andrei:m kirill:m maxim:m mikhail:m nikolai:m vladimir:m'],
  ['en', 'hannah:f:US kit:m:UK alexis:f:US cliff:m:US sienna:f:US cole:m:US brooke:f:US colin:m:UK gemma:f:UK haley:f:US heather:f:US miles:m:US sean:m:UK bree:f:US brittany:f:US bruce:m:US conor:m:UK donovan:m:US drew:m:US elise:f:US jack:m:UK kai:m:SG kelsey:f:US maeve:f:IE marcelo:m:PH marcus:m:US meena:f:IN meghan:f:US naveen:m:IN paige:f:US priya:f:IN rufus:m:UK sharon:f:AU tanner:m:UK wade:m:US wes:m:US'],
  ['de', 'benjamin:m christian:m janine:f magdalena:f moritz:m nadine:f rolf:m sonja:f sven:m tobias:m verena:f leonie:f:CH yannick:m:CH'],
  ['fr', 'arnaud:m benoit:m brigitte:f camille:f chloe:f florian:m julien:m mathieu:m pierre:m thierry:m veronique:f yasmine:f'],
  ['es', 'aina:f alfredo:m carmen:f cecilia:f duvan:m eduardo:m ernesto:m fernanda:f fiorella:f gustavo:m jaime:m martin:m mauricio:m patricia:f pilar:f rafael:m tomas:m valentina:f ysabel:f'],
  ['it', 'angela:f chiara:f federico:m giorgio:m matteo:m paola:f rocco:m sofia:f stefano:m vincenzo:m vito:m'],
  ['nl', 'anouk:f bram:m fleur:f irene:f luuk:m monique:f ruben:m sanne:f yvonne:f dirk:m:BE lotte:f:BE niels:m:BE veerle:f:BE'],
  ['pt', 'bianca:f:BR bruno:m:BR claudia:f:BR leandro:m:BR marcia:f:BR mariana:f:BR marta:f:BR mateus:m:BR miguel:m:BR renato:m:BR roberto:m:BR rodrigo:m:BR artur:m:PT benedita:f:PT catarina:f:PT hugo:m:PT pedro:m:PT ricardo:m:PT'],
  ['ja', 'ayumi:f hayato:m nozomi:f sayaka:f'],
  ['hi', 'ajay:m anjali:f arjun:m divya:f jyoti:f nikhil:m pallavi:f prachi:f rahul:m rajesh:m ritu:f shreya:f sunita:f vikram:m'],
  ['uk', 'denys:m:EA solomiya:f:EA'],
  ['pl', 'bartosz:m:EA ewa:f:EA justyna:f:EA kacper:m:EA konrad:m:EA zuzanna:f:EA'],
  ['tr', 'dilek:f:EA ecem:f:EA emre:m:EA gizem:f:EA mehmet:m:EA serkan:m:EA zeynep:f:EA'],
  ['zh', 'bo:m:EA haoran:m:EA jian:m:EA jie:m:EA lijuan:f:EA shufen:f:EA wenbo:m:EA wenjing:f:EA zhen:f:EA chiaying:f:TW kuanyu:m:TW yawen:f:TW yuting:f:TW manlok:m:HK'],
  ['ko', 'eunji:f:EA hyunwoo:m:EA mikyung:f:EA minjun:m:EA soojin:f:EA sungmin:m:EA'],
  ['sv', 'axel:m:EA charlotta:f:EA frida:f:EA ludvig:m:EA oskar:m:EA pontus:m:EA wilma:f:EA'],
  ['no', 'erlend:m:EA espen:m:EA ida:f:EA signe:f:EA silje:f:EA vegard:m:EA'],
  ['da', 'pernille:f:EA rasmus:m:EA rikke:m:EA'],
  ['fi', 'kirsi:f:EA teemu:m:EA'],
  ['cs', 'jakub:m:EA'],
  ['sk', 'dominika:f:EA juraj:m:EA'],
  ['bg', 'desislava:f:EA gergana:f:EA'],
  ['ro', 'cosmin:m:EA ioana:f:EA'],
  ['hu', 'bence:m:EA eszter:f:EA kinga:f:EA tibor:m:EA'],
  ['hr', 'dalibor:m:EA danijela:f:EA domagoj:m:EA jasna:f:EA josipa:f:EA mihaela:f:EA vedran:m:EA'],
  ['sl', 'gregor:m:EA katja:f:EA'],
  ['el', 'kostas:m:EA'],
  ['ca', 'jordi:m:EA judit:f:EA'],
  ['et', 'triin:f:EA'],
  ['lv', 'agnese:f:EA edgars:m:EA'],
  ['lt', 'goda:f:EA neringa:f:EA'],
  ['id', 'dewi:f:EA fajar:m:EA fitri:f:EA rizky:m:EA teguh:m:EA'],
  ['ms', 'haziq:m:EA izzah:f:EA'],
  ['tl', 'jerome:m:EA jomar:m:EA liezel:f:EA noel:m:EA trisha:f:EA'],
  ['vi', 'hoa:f:EA minh:m:EA'],
  ['bn', 'afsana:f:EA ishrat:f:EA mamun:m:EA sabbir:m:EA shuvo:m:EA sumaiya:f:EA'],
  ['gu', 'bhavna:f:EA hetal:f:EA jignesh:m:EA'],
  ['kn', 'manjunath:m:EA'],
  ['mr', 'pooja:f:EA pratik:m:EA sneha:f:EA'],
  ['ta', 'gokul:m:EA kavya:f:EA sowmya:f:EA vinoth:m:EA'],
  ['te', 'pavan:m:EA ravi:m:EA sravani:f:EA'],
  ['ur', 'ambreen:f:EA usman:m:EA'],
];

const MODEL_LABELS: Record<string, string> = {
  flux: 'Flux TTS',
  'aura-2': 'Aura-2',
  aura: 'Aura-1',
};

function capitalize(value: string): string {
  return value ? value[0].toUpperCase() + value.slice(1) : value;
}

function maskKey(message: string, key: string): string {
  return key ? message.split(key).join('[ключ скрыт]') : message;
}

function documentedFluxVoices(): DeepgramSpeechVoice[] {
  const result: DeepgramSpeechVoice[] = [];
  for (const [lang, raw] of DOCUMENTED_FLUX_BY_LANG) {
    for (const token of raw.split(' ')) {
      const [slug, gender, note] = token.split(':');
      if (!slug) continue;
      const details = [gender === 'f' ? 'ж' : 'м', note].filter(Boolean).join(', ');
      result.push({
        id: `flux-${slug}-${lang}`,
        name: details ? `${capitalize(slug)} · ${details}` : capitalize(slug),
        language: lang,
        model: 'flux',
      });
    }
  }
  return result;
}

function modelFamily(canonical: string, architecture: unknown): string {
  const lower = canonical.toLowerCase();
  if (lower.startsWith('flux-')) return 'flux';
  if (lower.startsWith('aura-2-')) return 'aura-2';
  if (lower.startsWith('aura-')) return 'aura';
  if (typeof architecture === 'string') {
    const arch = architecture.trim().toLowerCase();
    if (arch.startsWith('flux')) return 'flux';
    if (arch === 'aura-2') return 'aura-2';
    if (arch === 'aura' || arch === 'aura-1') return 'aura';
    if (arch) return arch;
  }
  return 'aura';
}

function modelRank(id: string): number {
  if (id === 'flux') return 0;
  if (id === 'aura-2') return 1;
  if (id === 'aura') return 2;
  return 3;
}

function languageRank(language: string | undefined): number {
  if (!language) return 3;
  const base = language.toLowerCase().split(/[-_]/)[0];
  if (base === 'ru') return 0;
  if (base === 'en') return 1;
  return 2;
}

function voiceNameFromCanonical(canonical: string, family: string): string {
  let stripped = canonical;
  if (stripped.startsWith(`${family}-`)) stripped = stripped.slice(family.length + 1);
  else if (stripped.startsWith('aura-')) stripped = stripped.slice(5);
  const parts = stripped.split('-');
  if (parts.length > 1 && /^[a-z]{2}$/i.test(parts[parts.length - 1])) parts.pop();
  return capitalize(parts.join(' ') || canonical);
}

export async function fetchDeepgramSpeechCatalog(
  apiKey: string,
  signal?: AbortSignal,
  fetcher?: typeof fetch,
): Promise<DeepgramSpeechCatalog> {
  signal?.throwIfAborted();
  const key = apiKey.trim();
  if (!key) throw new Error('Укажите API-ключ.');

  // Verify the API key without spending Deepgram credits.
  let auth = await deepgramRequest('/v1/auth/token', { method: 'GET', apiKey: key, signal }, fetcher);
  if (auth.status === 404) {
    auth = await deepgramRequest('/v1/projects', { method: 'GET', apiKey: key, signal }, fetcher);
  }
  if (auth.status === 401 || auth.status === 403) {
    throw new Error('Deepgram: неверный API-ключ.');
  }
  if (!auth.ok) {
    throw new Error(`Deepgram (${auth.status}): ${maskKey(readDeepgramError(auth.body, auth.status), key)}`);
  }

  // Load TTS models from the API without consuming synthesis quota.
  const modelsRes = await deepgramRequest('/v1/models', { method: 'GET', apiKey: key, signal }, fetcher);
  if (modelsRes.status === 401 || modelsRes.status === 403) {
    throw new Error('Deepgram: неверный API-ключ.');
  }
  if (!modelsRes.ok) {
    throw new Error(`Deepgram (${modelsRes.status}): ${maskKey(readDeepgramError(modelsRes.body, modelsRes.status), key)}`);
  }

  let parsed: DeepgramModelsPayload = {};
  try {
    parsed = JSON.parse(modelsRes.body) as DeepgramModelsPayload;
  } catch {
    throw new Error('Deepgram вернул некорректный список моделей.');
  }

  const seen = new Set<string>();
  const voices: DeepgramSpeechVoice[] = [];
  for (const entry of Array.isArray(parsed.tts) ? parsed.tts : []) {
    if (typeof entry.canonical_name !== 'string' || !entry.canonical_name.trim()) continue;
    const id = entry.canonical_name.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const family = modelFamily(id, entry.architecture);
    const languages = Array.isArray(entry.languages)
      ? entry.languages.filter((item): item is string => typeof item === 'string' && !!item.trim())
      : [];
    const fallbackLang = /-([a-z]{2})$/i.exec(id)?.[1]?.toLowerCase();
    const language = languages[0] ?? fallbackLang;
    const rawName = typeof entry.name === 'string' && entry.name.trim() ? capitalize(entry.name.trim()) : voiceNameFromCanonical(id, family);
    const tags = Array.isArray(entry.metadata?.tags)
      ? entry.metadata.tags.filter((item): item is string => typeof item === 'string').map(item => item.toLowerCase())
      : [];
    const gender = tags.some(tag => tag === 'feminine' || tag === 'female') ? 'ж'
      : tags.some(tag => tag === 'masculine' || tag === 'male') ? 'м' : '';
    const accent = typeof entry.metadata?.accent === 'string' ? entry.metadata.accent.trim() : '';
    const suffix = [gender, accent].filter(Boolean).join(', ');
    voices.push({
      id,
      name: suffix ? `${rawName} · ${suffix}` : rawName,
      language,
      model: family,
    });
  }

  let notice: string | undefined;
  if (!voices.some(voice => voice.model === 'flux')) {
    voices.push(...documentedFluxVoices());
    notice = 'Голоса Flux TTS не передаются в /v1/models: дополнены из документации Deepgram.';
  }

  voices.sort((left, right) => {
    const modelDiff = modelRank(left.model) - modelRank(right.model);
    if (modelDiff !== 0) return modelDiff;
    const langDiff = languageRank(left.language) - languageRank(right.language);
    if (langDiff !== 0) return langDiff;
    const langCodeDiff = (left.language ?? '').localeCompare(right.language ?? '');
    if (langCodeDiff !== 0) return langCodeDiff;
    return left.name.localeCompare(right.name);
  });

  const families = [...new Set(voices.map(voice => voice.model))].sort((left, right) => {
    const rankDiff = modelRank(left) - modelRank(right);
    return rankDiff !== 0 ? rankDiff : left.localeCompare(right);
  });
  const models: DeepgramSpeechModel[] = families.map(id => ({ id, name: MODEL_LABELS[id] ?? id }));
  return { models, voices, notice };
}

export function isDeepgramFluxConfig(config: Pick<DeepgramSpeechSettings, 'model' | 'voice'>): boolean {
  return config.model === 'flux' || config.voice.startsWith('flux-');
}

export function deepgramSpeakUrl(config: DeepgramSpeechSettings): string {
  const flux = isDeepgramFluxConfig(config);
  const params = new URLSearchParams();
  params.set('model', config.voice);
  params.set('encoding', 'linear16');
  params.set('sample_rate', String(DEEPGRAM_TTS_SAMPLE_RATE));
  if (flux) {
    const speed = Math.round(Math.max(0.5, Math.min(1.5, config.speed)) * 20) / 20;
    if (speed !== 1) params.set('speed', String(speed));
    const expressivity = Math.round(Math.max(-2, Math.min(2, config.expressivity)));
    if (expressivity !== 0) params.set('expressivity', String(expressivity));
    if (config.normalizeVolume === false) params.set('normalize_volume', 'false');
    return `wss://api.deepgram.com/v2/speak?${params}`;
  }
  if (config.model === 'aura-2') {
    const speed = Math.round(Math.max(0.7, Math.min(1.5, config.speed)) * 20) / 20;
    if (speed !== 1) params.set('speed', String(speed));
  }
  return `wss://api.deepgram.com/v1/speak?${params}`;
}

/** Splits long text into chunks within Deepgram's per-message limit while preserving exact whitespace. */
export function splitDeepgramSpeakChunks(text: string, maxChars = DEEPGRAM_SPEAK_CHUNK_LIMIT): string[] {
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    if (text.length - offset <= maxChars) {
      chunks.push(text.slice(offset));
      break;
    }
    const window = text.slice(offset, offset + maxChars);
    let cut = -1;
    // Prefer splitting after a sentence boundary or paragraph break, then whitespace.
    const sentenceMatches = [...window.matchAll(/[.!?…\n]+\s+/g)];
    if (sentenceMatches.length) {
      const last = sentenceMatches[sentenceMatches.length - 1];
      cut = (last.index ?? 0) + last[0].length;
    }
    if (cut <= 0) {
      const space = window.lastIndexOf(' ');
      if (space > 0) cut = space + 1;
    }
    if (cut <= 0) cut = maxChars;
    chunks.push(text.slice(offset, offset + cut));
    offset += cut;
  }
  return chunks;
}

/** Splits text into trimmed sentences/paragraphs whose exact substrings match the original text. */
export function splitDeepgramSentences(text: string): string[] {
  const sentences: string[] = [];
  const boundary = /([.!?…]+["'»”’)\]]*(?=\s|$)|\r?\n+)/g;
  let offset = 0;
  let match: RegExpExecArray | null;
  while ((match = boundary.exec(text)) !== null) {
    const end = match.index + match[0].length;
    const part = text.slice(offset, end).trim();
    if (part) sentences.push(part);
    offset = end;
  }
  const tail = text.slice(offset).trim();
  if (tail) sentences.push(tail);
  return sentences.length ? sentences : [text.trim()].filter(Boolean);
}

// 16-bit mono PCM in a WAV container.
function pcmToWav(bytes: Uint8Array, rate: number): Blob {
  const buffer = new ArrayBuffer(44 + bytes.length);
  const view = new DataView(buffer);
  const write = (offset: number, value: string) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  write(0, 'RIFF'); view.setUint32(4, 36 + bytes.length, true); write(8, 'WAVE'); write(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  write(36, 'data'); view.setUint32(40, bytes.length, true); new Uint8Array(buffer, 44).set(bytes);
  return new Blob([buffer], { type: 'audio/wav' });
}

export async function streamDeepgramSpeech(
  config: DeepgramSpeechSettings,
  text: string,
  signal: AbortSignal | undefined,
  onPcm: (chunk: Uint8Array, rate: number) => void,
  createWebSocket?: DeepgramWebSocketFactory,
  onMark?: (mark: SpeechMark) => void,
): Promise<Blob> {
  signal?.throwIfAborted();
  if (!text.trim()) throw new Error('Нет текста для озвучки.');
  const key = config.apiKey.trim();
  if (!key) throw new Error('Укажите API-ключ Deepgram.');
  if (!config.voice) throw new Error('Выберите голос озвучки.');

  const flux = isDeepgramFluxConfig(config);
  const url = deepgramSpeakUrl(config);
  // Send one Flush turn per sentence when marks are requested so each sentence gets exact [from, to] audio bounds.
  const turns = onMark ? splitDeepgramSentences(text) : [text];
  const bytesPerSecond = DEEPGRAM_TTS_SAMPLE_RATE * 2;
  const pieces: Uint8Array[] = [];

  await new Promise<void>((resolve, reject) => {
    const socket = createWebSocket
      ? createWebSocket(url, ['token', key])
      : new WebSocket(url, ['token', key]);
    socket.binaryType = 'arraybuffer';

    let settled = false;
    let opened = false;
    let lastWarning = '';
    let turnIndex = 0;
    let totalBytes = 0;
    let turnStartBytes = 0;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = () => {
      if (connectTimer !== undefined) { clearTimeout(connectTimer); connectTimer = undefined; }
      if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined; }
    };

    const closeQuietly = (graceful: boolean) => {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        if (graceful && socket.readyState === WS_OPEN) {
          socket.send(JSON.stringify({ type: 'Close' }));
        }
        socket.close();
      } catch {
        // Ignore already-closed WebSocket errors.
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimers();
      signal?.removeEventListener('abort', onAbort);
      closeQuietly(true);
      resolve();
    };

    const fail = (error: unknown, interrupt = false) => {
      if (settled) return;
      settled = true;
      clearTimers();
      signal?.removeEventListener('abort', onAbort);
      if (interrupt && socket.readyState === WS_OPEN) {
        try { socket.send(JSON.stringify({ type: flux ? 'Interrupt' : 'Clear' })); } catch { /* ignore */ }
      }
      closeQuietly(interrupt);
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    const sendCurrentTurn = () => {
      const turnText = turns[turnIndex];
      for (const chunk of splitDeepgramSpeakChunks(turnText)) {
        socket.send(JSON.stringify({ type: 'Speak', text: chunk }));
      }
      socket.send(JSON.stringify({ type: 'Flush' }));
    };

    const emitTurnMark = () => {
      if (!onMark || turnIndex >= turns.length || totalBytes <= turnStartBytes) return;
      onMark({
        kind: 'SentenceBoundary',
        text: turns[turnIndex],
        from: turnStartBytes / bytesPerSecond,
        to: totalBytes / bytesPerSecond,
      });
    };

    const resetIdleTimer = () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        fail(new Error('Deepgram TTS: превышено время ожидания ответа.'));
      }, WS_IDLE_TIMEOUT_MS);
    };

    const onAbort = () => {
      fail(new DOMException('Озвучка отменена', 'AbortError'), true);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    connectTimer = setTimeout(() => {
      fail(new Error('Deepgram TTS: не удалось подключиться по WebSocket.'));
    }, WS_CONNECT_TIMEOUT_MS);

    socket.onopen = () => {
      if (settled) { closeQuietly(false); return; }
      opened = true;
      if (connectTimer !== undefined) { clearTimeout(connectTimer); connectTimer = undefined; }
      resetIdleTimer();
      try {
        sendCurrentTurn();
      } catch (error) {
        fail(new Error(`Deepgram TTS: ${maskKey(error instanceof Error ? error.message : String(error), key)}`));
      }
    };

    const handlePcm = (bytes: Uint8Array) => {
      totalBytes += bytes.length;
      pieces.push(bytes);
      onPcm(bytes, DEEPGRAM_TTS_SAMPLE_RATE);
      emitTurnMark();
    };

    socket.onmessage = event => {
      if (settled) return;
      resetIdleTimer();
      const data = event.data;
      if (data instanceof ArrayBuffer) {
        if (data.byteLength > 0) handlePcm(new Uint8Array(data));
        return;
      }
      if (ArrayBuffer.isView(data)) {
        if (data.byteLength > 0) handlePcm(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
        return;
      }
      if (typeof data !== 'string') return;
      let parsed: Record<string, unknown>;
      try {
        const raw: unknown = JSON.parse(data);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
        parsed = raw as Record<string, unknown>;
      } catch {
        return;
      }
      const type = parsed.type;
      if (type === 'Error') {
        const description = [parsed.description, parsed.err_msg, parsed.message, parsed.code]
          .find((value): value is string => typeof value === 'string' && !!value.trim());
        fail(new Error(`Deepgram TTS: ${maskKey(description ?? 'ошибка синтеза.', key)}`));
        return;
      }
      if (type === 'Warning') {
        const description = typeof parsed.description === 'string' ? parsed.description.trim() : '';
        if (description) lastWarning = description;
        console.warn('[deepgram-tts] warning', parsed);
        return;
      }
      if (flux && type === 'SessionMetadata') {
        emitTurnMark();
        finish();
        return;
      }
      // Flux (/v2/speak) may send trailing audio between Flushed and SpeechMetadata;
      // Aura (/v1/speak) completes the turn on Flushed.
      if (flux ? type === 'SpeechMetadata' : type === 'Flushed') {
        emitTurnMark();
        turnIndex++;
        turnStartBytes = totalBytes;
        if (turnIndex < turns.length) {
          try {
            sendCurrentTurn();
          } catch (error) {
            fail(new Error(`Deepgram TTS: ${maskKey(error instanceof Error ? error.message : String(error), key)}`));
          }
        } else {
          finish();
        }
      }
    };

    socket.onerror = () => {
      // Wait for onclose when possible so close code/reason can provide details.
      if (settled) return;
      if (!opened && socket.readyState >= 2) {
        fail(new Error('Deepgram TTS: не удалось подключиться. Проверьте API-ключ и выбранный голос.'));
      }
    };

    socket.onclose = event => {
      if (settled) return;
      if (event.code === 1000 && pieces.length > 0) {
        emitTurnMark();
        finish();
        return;
      }
      const reason = typeof event.reason === 'string' && event.reason.trim()
        ? maskKey(event.reason.trim(), key)
        : '';
      if (!opened) {
        fail(new Error(reason
          ? `Deepgram TTS: ${reason}`
          : 'Deepgram TTS: не удалось подключиться. Проверьте API-ключ и выбранный голос.'));
        return;
      }
      fail(new Error(reason
        ? `Deepgram TTS: соединение закрыто (${reason}).`
        : lastWarning
          ? `Deepgram TTS: ${maskKey(lastWarning, key)}`
          : `Deepgram TTS: соединение прервано (код ${event.code}).`));
    };
  });

  signal?.throwIfAborted();
  if (!pieces.length) throw new Error('Deepgram TTS не вернул аудио.');
  const total = pieces.reduce((size, piece) => size + piece.length, 0);
  const joined = new Uint8Array(total);
  pieces.reduce((offset, piece) => { joined.set(piece, offset); return offset + piece.length; }, 0);
  return pcmToWav(joined, DEEPGRAM_TTS_SAMPLE_RATE);
}
