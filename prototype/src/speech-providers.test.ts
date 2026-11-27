import { describe, expect, it, vi } from 'vitest';
import { createStep } from './scenario';
import { normalizeSpeechProviders, speechConfigurationError } from './speech-provider-settings';
import { audioFromBase64, fetchSpeechCatalog, parsePiperVoices, speechStreams, streamElevenSpeech, streamGeminiSpeech, synthesizeProviderSpeech } from './speech-providers';
import { deepgramSpeakUrl, splitDeepgramSpeakChunks, streamDeepgramSpeech } from './deepgram/speech';

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const options = () => {
  const value = normalizeSpeechProviders();
  value.gemini = { apiKey: 'test-google', model: 'gemini-3.8-flash-tts', voice: 'Kore', style: 'спокойно', volume: .4 };
  value.elevenlabs = { ...value.elevenlabs, apiKey: 'test-eleven', model: 'eleven_multilingual_v2', voice: 'voice-1' };
  value.deepgram = { apiKey: 'test-deepgram', model: 'flux', voice: 'flux-olga-ru', speed: 1, expressivity: 0, normalizeVolume: true, volume: 1 };
  value.piper = { ...value.piper, voice: 'ru_RU-test-medium', speakerId: 2, lengthScale: 1.2, noiseScale: 0, noiseWScale: .8 };
  return value;
};

describe('speech provider discovery', () => {
  it('loads Gemini TTS models and voices with pagination, without generating audio or exposing the key in URLs', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }], nextPageToken: 'models-2' }))
      .mockResolvedValueOnce(response({ models: [
        { name: 'models/gemini-3.8-flash-tts', displayName: 'Flash TTS', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-pro-tts', supportedGenerationMethods: ['generateContent'] },
      ] }))
      .mockResolvedValueOnce(response({ voices: [{ id: 'Kore', display_name: 'Кора', language_code: 'ru' }], next_page_token: 'voices-2' }))
      .mockResolvedValueOnce(response({ voices: [{ id: 'Puck' }] }));
    const catalog = await fetchSpeechCatalog('gemini', options(), undefined, fetcher);
    expect(catalog.models).toEqual([{ id: 'gemini-3.8-flash-tts', name: 'Flash TTS' }]);
    expect(catalog.voices.map(voice => voice.id)).toEqual(['Kore', 'Puck']);
    for (const [url, init] of fetcher.mock.calls) {
      expect(String(url)).not.toContain('test-google');
      expect(init?.headers).toEqual({ 'x-goog-api-key': 'test-google' });
      expect(init?.method).toBeUndefined();
    }
    expect(String(fetcher.mock.calls[1][0])).toContain('pageToken=models-2');
    expect(String(fetcher.mock.calls[3][0])).toContain('page_token=voices-2');
  });

  it('uses documented Gemini voices only when discovery is unsupported, not on authentication failure', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response({ models: [] })).mockResolvedValueOnce(response({}, 404));
    expect((await fetchSpeechCatalog('gemini', options(), undefined, fetcher)).voices.some(voice => voice.id === 'Kore')).toBe(true);
    fetcher.mockResolvedValueOnce(response({ models: [] })).mockResolvedValueOnce(response({ error: { message: 'Denied' } }, 403));
    await expect(fetchSpeechCatalog('gemini', options(), undefined, fetcher)).rejects.toThrow('403');
  });

  it('discovers ElevenLabs TTS capabilities, languages and all voice pages using read-only calls', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response([
      { model_id: 'tts', name: 'TTS', can_do_text_to_speech: true, can_use_style: true, can_use_speaker_boost: false, languages: [{ language_id: 'ru', name: 'Русский' }] },
      { model_id: 'stt', can_do_text_to_speech: false },
    ])).mockResolvedValueOnce(response({ voices: [{ voice_id: 'first', name: 'First' }], next_page_token: 'next' }))
      .mockResolvedValueOnce(response({ voices: [{ voice_id: 'second' }] }));
    const catalog = await fetchSpeechCatalog('elevenlabs', options(), undefined, fetcher);
    expect(catalog.models).toEqual([{ id: 'tts', name: 'TTS', style: true, speakerBoost: false, languages: [{ id: 'ru', name: 'Русский' }] }]);
    expect(catalog.voices.map(voice => voice.id)).toEqual(['first', 'second']);
    expect(fetcher.mock.calls.every(([, init]) => !init?.method && !init?.body)).toBe(true);
  });

  it('discovers installed Piper voices and speakers without synthesis or downloads', async () => {
    const piper = vi.fn().mockResolvedValue(response({ ru_RU_test: { num_speakers: 3, speaker_id_map: { Ирина: 2 }, language: { code: 'ru_RU' }, inference: { length_scale: 1 } } }));
    const catalog = await fetchSpeechCatalog('piper', options(), undefined, fetch, piper);
    expect(piper).toHaveBeenCalledWith('http://127.0.0.1:5000', 'voices', undefined, expect.any(AbortSignal));
    expect(catalog.voices[0].speakers?.[2]).toEqual({ id: 2, name: 'Ирина' });
    expect(parsePiperVoices(null)).toEqual([]);
  });

  it('verifies Deepgram key and discovers TTS models without spending credits, supplementing documented Flux voices', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({}, 404))
      .mockResolvedValueOnce(response({ projects: [{ project_id: 'p1' }] }))
      .mockResolvedValueOnce(response({
        tts: [
          { name: 'Thalia', canonical_name: 'aura-2-thalia-en', architecture: 'aura-2', languages: ['en'], metadata: { accent: 'US', tags: ['feminine'] } },
          { name: 'Asteria', canonical_name: 'aura-asteria-en', architecture: 'aura', languages: ['en'], metadata: { tags: ['feminine'] } },
        ],
      }));
    const catalog = await fetchSpeechCatalog('deepgram', options(), undefined, fetcher);
    expect(catalog.models.map(model => model.id)).toEqual(['flux', 'aura-2', 'aura']);
    expect(catalog.voices.some(voice => voice.id === 'flux-olga-ru' && voice.model === 'flux')).toBe(true);
    expect(catalog.voices.some(voice => voice.id === 'aura-2-thalia-en' && voice.model === 'aura-2')).toBe(true);
    expect(catalog.notice).toContain('Flux TTS');
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.deepgram.com/v1/auth/token',
      'https://api.deepgram.com/v1/projects',
      'https://api.deepgram.com/v1/models',
    ]);
    for (const [url, init] of fetcher.mock.calls) {
      expect(String(url)).not.toContain('test-deepgram');
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Token test-deepgram');
      expect(init?.method).toBe('GET');
    }
  });

  it('rejects invalid Deepgram key without masking failure', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response({ err_msg: 'Invalid credentials' }, 401));
    await expect(fetchSpeechCatalog('deepgram', options(), undefined, fetcher)).rejects.toThrow('неверный API-ключ');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('speech synthesis', () => {
  it('sends Gemini 3.8 the exact transcript, separate style metadata, and decodes WAV', async () => {
    const step = { ...createStep('speak'), speechProvider: 'gemini' as const, speechProviders: options() };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response({ steps: [{ type: 'model_output', content: [{ type: 'audio', mime_type: 'audio/wav', data: btoa('RIFFtest') }] }] }));
    const blob = await synthesizeProviderSpeech(step, 'Ответ: 4.', undefined, fetcher);
    expect(await blob.text()).toBe('RIFFtest');
    expect(fetcher.mock.calls[0][0]).toMatch(/\/interactions$/);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).input[0].content[0]).toEqual({ type: 'text', text: 'Ответ: 4.', annotations: [{ type: 'speech_metadata', style: 'спокойно' }] });
  });

  it('wraps legacy Gemini PCM in a playable WAV header at the supplied sample rate', async () => {
    const step = { ...createStep('speak'), speechProvider: 'gemini' as const, speechProviders: options() };
    step.speechProviders.gemini.model = 'gemini-2.5-flash-preview-tts';
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response({ candidates: [{ content: { parts: [{ inlineData: { data: btoa('\x00\x01\x02\x03'), mimeType: 'audio/L16;codec=pcm;rate=24000' } }] } }] }));
    const blob = await synthesizeProviderSpeech(step, 'Текст', undefined, fetcher);
    const bytes = await blob.arrayBuffer(), view = new DataView(bytes);
    expect(blob.type).toBe('audio/wav'); expect(blob.size).toBe(48);
    expect(view.getUint32(24, true)).toBe(24000); expect(view.getUint32(40, true)).toBe(4);
    expect(fetcher.mock.calls[0][0]).toMatch(/:generateContent$/);
    expect(audioFromBase64(btoa('RIFF'), 'audio/wav').size).toBe(4);
  });

  it('uses ElevenLabs MP3 available on the free tier and excludes unsupported voice controls', async () => {
    const step = { ...createStep('speak'), speechProvider: 'elevenlabs' as const, speechProviders: options() };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('MP3'));
    expect((await synthesizeProviderSpeech(step, 'Текст', undefined, fetcher)).type).toBe('audio/mpeg');
    expect(fetcher.mock.calls[0][0]).toContain('/voice-1?output_format=mp3_44100_128');
    const body = JSON.parse(String(fetcher.mock.calls[0][1]?.body));
    expect(body.model_id).toBe('eleven_multilingual_v2');
    expect(body.voice_settings).not.toHaveProperty('style');
    expect(body.voice_settings).not.toHaveProperty('use_speaker_boost');
  });

  it('sends Piper its selected voice, speaker, and synthesis settings without cloud calls', async () => {
    const step = { ...createStep('speak'), speechProvider: 'piper' as const, speechProviders: options() };
    const fetcher = vi.fn<typeof fetch>();
    const piper = vi.fn().mockResolvedValueOnce(response({ 'ru_RU-test-medium': { num_speakers: 3 } })).mockResolvedValueOnce(new Response('WAV'));
    expect(await (await synthesizeProviderSpeech(step, 'Ответ', undefined, fetcher, piper)).text()).toBe('WAV');
    expect(fetcher).not.toHaveBeenCalled();
    expect(piper).toHaveBeenCalledWith('http://127.0.0.1:5000', 'synthesize', {
      text: 'Ответ', voice: 'ru_RU-test-medium', speaker_id: 2, length_scale: 1.2, noise_scale: 0, noise_w_scale: .8,
    }, expect.any(AbortSignal));
  });

  it('does not let Piper silently replace a removed voice with the server default', async () => {
    const step = { ...createStep('speak'), speechProvider: 'piper' as const, speechProviders: options() };
    const piper = vi.fn().mockResolvedValue(response({}));
    await expect(synthesizeProviderSpeech(step, 'Текст', undefined, fetch, piper)).rejects.toThrow('не загружен');
    expect(piper).toHaveBeenCalledTimes(1);
  });

  it('stops before any request if cancelled or missing required settings', async () => {
    const step = { ...createStep('speak'), speechProvider: 'gemini' as const, speechProviders: options() };
    const fetcher = vi.fn<typeof fetch>();
    await expect(synthesizeProviderSpeech(step, 'Текст', AbortSignal.abort(), fetcher)).rejects.toThrow();
    step.speechProviders.gemini.apiKey = '';
    await expect(synthesizeProviderSpeech(step, 'Текст', undefined, fetcher)).rejects.toThrow('API-ключ');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reports quota errors without retrying synthesis or exposing the key', async () => {
    const step = { ...createStep('speak'), speechProvider: 'gemini' as const, speechProviders: options() };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response({ error: { message: 'Quota test-google exhausted' } }, 429));
    await expect(synthesizeProviderSpeech(step, 'Текст', undefined, fetcher)).rejects.toThrow('Quota [ключ скрыт] exhausted');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('streamed speech', () => {
  // Splits text into byte chunks at arbitrary places, like a network does.
  const chunked = (text: string, size: number) => {
    const bytes = new TextEncoder().encode(text);
    return new Response(new ReadableStream({ start(controller) {
      for (let offset = 0; offset < bytes.length; offset += size) controller.enqueue(bytes.slice(offset, offset + size));
      controller.close();
    } }), { status: 200 });
  };

  it('plays Gemini PCM pieces as server-sent events arrive and keeps the whole WAV', async () => {
    const piece = (bytes: number[]) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: {
      mimeType: 'audio/l16; rate=24000; channels=1', data: btoa(String.fromCharCode(...bytes)) } }] } }] })}

`;
    const fetcher = vi.fn(async () => chunked(piece([1, 2, 3]) + piece([4, 5, 6, 7]), 7));
    const pieces: number[][] = [];
    const audio = await streamGeminiSpeech({ ...options().gemini, model: 'gemini-3.1-flash-tts-preview' }, 'Текст', undefined,
      fetcher as unknown as typeof fetch, (chunk, rate) => { expect(rate).toBe(24000); pieces.push([...chunk]); });
    expect(String((fetcher.mock.calls[0] as unknown[])[0])).toContain(':streamGenerateContent?alt=sse');
    expect(pieces).toEqual([[1, 2, 3], [4, 5, 6, 7]]);
    expect(audio.type).toBe('audio/wav');
    expect(audio.size).toBe(44 + 7);
  });

  it('reports a Gemini error event', async () => {
    const fetcher = vi.fn(async () => chunked(`data: ${JSON.stringify({ error: { message: 'quota' } })}

`, 5));
    await expect(streamGeminiSpeech(options().gemini, 'Текст', undefined, fetcher as unknown as typeof fetch, () => {}))
      .rejects.toThrow('quota');
  });

  it('streams ElevenLabs MP3 and word/sentence marks from stream/with-timestamps', async () => {
    const align = (text: string, start: number, step = 0.1) => ({
      characters: [...text],
      character_start_times_seconds: [...text].map((_, i) => +(start + i * step).toFixed(3)),
      character_end_times_seconds: [...text].map((_, i) => +(start + (i + 1) * step).toFixed(3)),
    });
    const line = (audio: string, alignment: ReturnType<typeof align> | null) => `${JSON.stringify({ audio_base64: btoa(audio), alignment })}\n`;
    const body = line('mp3-', align('Цена 3.14. При', 0))
      + line('next', align('вет, мир!', 1.4))
      + line('tail', null);
    const fetcher = vi.fn(async () => chunked(body, 11));
    const chunks: number[] = [];
    const marks: { kind: string; text: string; from: number; to: number }[] = [];
    const audio = await streamElevenSpeech(options().elevenlabs, 'Цена 3.14. Привет, мир!', undefined,
      fetcher as unknown as typeof fetch, chunk => chunks.push(chunk.length), mark => marks.push(mark));
    expect(String((fetcher.mock.calls[0] as unknown[])[0])).toContain('/v1/text-to-speech/voice-1/stream/with-timestamps?output_format=mp3_44100_128');
    expect(chunks).toEqual([4, 4, 4]);
    expect(audio.type).toBe('audio/mpeg');
    expect(await audio.text()).toBe('mp3-nexttail');
    expect(marks.filter(mark => mark.kind === 'SentenceBoundary')).toEqual([
      { kind: 'SentenceBoundary', text: 'Цена 3.14.', from: 0, to: 1 },
      { kind: 'SentenceBoundary', text: 'Привет, мир!', from: 1.1, to: 2.3 },
    ]);
    expect(marks.filter(mark => mark.kind === 'WordBoundary').map(mark => mark.text)).toEqual(['Цена', '3.14', 'Привет', 'мир']);
  });

  it('plays Gemini 3.8 audio from Interactions API step.delta events', async () => {
    const event = (body: unknown) => `event: x
data: ${JSON.stringify(body)}

`;
    const fetcher = vi.fn(async () => chunked(event({ event_type: 'interaction.created' })
      + event({ event_type: 'step.delta', delta: { type: 'audio', mime_type: 'audio/l16', sample_rate: 24000, data: btoa('') } }), 9));
    const pieces: number[][] = [];
    await streamGeminiSpeech(options().gemini, 'Текст', undefined, fetcher as unknown as typeof fetch, chunk => pieces.push([...chunk]));
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/interactions?alt=sse');
    expect(JSON.parse(String(init.body)).stream).toBe(true);
    expect(pieces).toEqual([[1, 2]]);
  });

  it('streams Gemini 3.x and Deepgram, not Gemini 2.5 or Piper', () => {
    const step = (model: string) => ({ speechProvider: 'gemini' as const, speechProviders: { ...options(), gemini: { ...options().gemini, model } } });
    expect(speechStreams(step('gemini-3.1-flash-tts-preview'))).toBe(true);
    expect(speechStreams(step('gemini-2.5-flash-preview-tts'))).toBe(false);
    expect(speechStreams(step('gemini-3.8-flash-tts'))).toBe(true);
    expect(speechStreams({ speechProvider: 'deepgram', speechProviders: options() })).toBe(true);
    expect(speechStreams({ speechProvider: 'piper' })).toBe(false);
  });

  it('builds Deepgram WebSocket URLs for Flux and Aura with only supported parameters', () => {
    const fluxUrl = deepgramSpeakUrl({ apiKey: 'k', model: 'flux', voice: 'flux-olga-ru', speed: 1.25, expressivity: 2, normalizeVolume: false, volume: 1 });
    expect(fluxUrl).toBe('wss://api.deepgram.com/v2/speak?model=flux-olga-ru&encoding=linear16&sample_rate=24000&speed=1.25&expressivity=2&normalize_volume=false');
    const aura2Url = deepgramSpeakUrl({ apiKey: 'k', model: 'aura-2', voice: 'aura-2-thalia-en', speed: 0.5, expressivity: 2, normalizeVolume: false, volume: 1 });
    expect(aura2Url).toBe('wss://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000&speed=0.7');
    const aura1Url = deepgramSpeakUrl({ apiKey: 'k', model: 'aura', voice: 'aura-asteria-en', speed: 1.2, expressivity: 2, normalizeVolume: false, volume: 1 });
    expect(aura1Url).toBe('wss://api.deepgram.com/v1/speak?model=aura-asteria-en&encoding=linear16&sample_rate=24000');
  });

  it('streams Deepgram Flux PCM over WebSocket and waits for SpeechMetadata after trailing audio', async () => {
    const sent: string[] = [];
    let openedUrl = '';
    let openedProtocols: string[] = [];
    const fakeSocketFactory = (url: string, protocols: string[]) => {
      openedUrl = url;
      openedProtocols = protocols;
      const socket = {
        binaryType: 'blob',
        readyState: 1,
        onopen: null as ((event: Event) => void) | null,
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null as ((event: Event) => void) | null,
        onclose: null as ((event: CloseEvent) => void) | null,
        send: (payload: string) => {
          sent.push(payload);
          if (payload === JSON.stringify({ type: 'Flush' })) {
            queueMicrotask(() => {
              socket.onmessage?.({ data: new Uint8Array([1, 2, 3, 4]).buffer } as MessageEvent);
              socket.onmessage?.({ data: JSON.stringify({ type: 'Flushed' }) } as MessageEvent);
              // Flux can send trailing PCM after Flushed before SpeechMetadata.
              socket.onmessage?.({ data: new Uint8Array([5, 6]).buffer } as MessageEvent);
              socket.onmessage?.({ data: JSON.stringify({ type: 'SpeechMetadata' }) } as MessageEvent);
            });
          }
        },
        close: () => { socket.readyState = 3; },
      };
      queueMicrotask(() => socket.onopen?.(new Event('open')));
      return socket as unknown as WebSocket;
    };
    const pieces: number[][] = [];
    const blob = await streamDeepgramSpeech(options().deepgram, 'Привет, мир!', undefined, (chunk, rate) => {
      expect(rate).toBe(24000);
      pieces.push([...chunk]);
    }, fakeSocketFactory);
    expect(openedUrl).toContain('wss://api.deepgram.com/v2/speak?');
    expect(openedProtocols).toEqual(['token', 'test-deepgram']);
    expect(sent).toEqual([
      JSON.stringify({ type: 'Speak', text: 'Привет, мир!' }),
      JSON.stringify({ type: 'Flush' }),
      JSON.stringify({ type: 'Close' }),
    ]);
    expect(pieces).toEqual([[1, 2, 3, 4], [5, 6]]);
    expect(blob.type).toBe('audio/wav');
    expect(blob.size).toBe(44 + 6);
  });

  it('completes Deepgram Aura turns on Flushed and splits long text preserving whitespace', async () => {
    const longText = `${'Первое предложение. '.repeat(90)}Конец.`;
    const chunks = splitDeepgramSpeakChunks(longText, 500);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every(chunk => chunk.length <= 500)).toBe(true);
    expect(chunks.join('')).toBe(longText);

    const sent: string[] = [];
    const fakeSocketFactory = () => {
      const socket = {
        binaryType: 'blob',
        readyState: 1,
        onopen: null as ((event: Event) => void) | null,
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null as ((event: Event) => void) | null,
        onclose: null as ((event: CloseEvent) => void) | null,
        send: (payload: string) => {
          sent.push(payload);
          if (payload === JSON.stringify({ type: 'Flush' })) {
            queueMicrotask(() => {
              socket.onmessage?.({ data: new Uint8Array([9, 10]).buffer } as MessageEvent);
              socket.onmessage?.({ data: JSON.stringify({ type: 'Flushed' }) } as MessageEvent);
            });
          }
        },
        close: () => { socket.readyState = 3; },
      };
      queueMicrotask(() => socket.onopen?.(new Event('open')));
      return socket as unknown as WebSocket;
    };
    const aura = { ...options().deepgram, model: 'aura-2', voice: 'aura-2-thalia-en' };
    const blob = await streamDeepgramSpeech(aura, 'Hello', undefined, () => {}, fakeSocketFactory);
    expect(sent).toEqual([
      JSON.stringify({ type: 'Speak', text: 'Hello' }),
      JSON.stringify({ type: 'Flush' }),
      JSON.stringify({ type: 'Close' }),
    ]);
    expect(blob.size).toBe(44 + 2);
  });

  it('validates Deepgram required settings and Flux/Aura voice compatibility', () => {
    const cfg = options();
    expect(speechConfigurationError('deepgram', cfg)).toBeNull();
    cfg.deepgram.voice = 'aura-2-thalia-en';
    expect(speechConfigurationError('deepgram', cfg)).toContain('Flux');
    cfg.deepgram.apiKey = '';
    expect(speechConfigurationError('deepgram', cfg)).toContain('Deepgram');
  });
});
