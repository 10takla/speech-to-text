import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { seekTo, useActiveSpeech, useSpeechLoading, useSpeechMarks, useSpeechTime, type SpeechAudio, type SpeechMark } from './speech-playback-control';
import './speech-text.scss';

interface Span { start: number; end: number; from: number; to: number }

/** Finds the marked words or sentences in the shown text, one after another. */
export function locate(body: string, marks: readonly Pick<SpeechMark, 'kind' | 'text' | 'from' | 'to'>[], kind: SpeechMark['kind']): Span[] {
  const found: Span[] = [];
  let cursor = 0;
  for (const mark of marks) {
    if (mark.kind !== kind) continue;
    const start = body.indexOf(mark.text, cursor);
    if (start < 0) continue;
    found.push({ start, end: start + mark.text.length, from: mark.from, to: mark.to });
    cursor = start + mark.text.length;
  }
  return found;
}

/** How much of the sentence has been spoken, in per cent of its text. By the words, not by the sentence's
 * time: the time of a sentence includes the pause after it, so a fill by time would lag the voice. */
export function sentenceFill(sentence: Span, words: readonly Span[], time: number): number {
  if (time >= sentence.to || time === Infinity) return 100;
  if (time <= sentence.from) return 0;
  const inside = words.filter(word => word.start >= sentence.start && word.end <= sentence.end);
  if (!inside.length) return (time - sentence.from) / Math.max(.05, sentence.to - sentence.from) * 100;
  let offset = 0;
  for (const word of inside) {
    if (time >= word.to) { offset = word.end - sentence.start; continue; }
    if (time >= word.from) offset = word.start - sentence.start + (time - word.from) / Math.max(.01, word.to - word.from) * (word.end - word.start);
    break;
  }
  return Math.min(100, offset / Math.max(1, sentence.end - sentence.start) * 100);
}

/** The time that matches a place of the sentence, in per cent of its text: the opposite of sentenceFill. */
export function timeAtFill(sentence: Span, words: readonly Span[], fraction: number): number {
  const inside = words.filter(word => word.start >= sentence.start && word.end <= sentence.end);
  if (!inside.length) return sentence.from + fraction * (sentence.to - sentence.from);
  const offset = sentence.start + fraction * (sentence.end - sentence.start);
  for (const word of inside) {
    if (offset < word.start) return word.from;
    if (offset <= word.end) return word.from + (offset - word.start) / Math.max(1, word.end - word.start) * (word.to - word.from);
  }
  return inside[inside.length - 1].to;
}

interface Line { left: number; top: number; width: number }

// The text is ONE text node that never changes while the speech is shown: nothing is wrapped,
// nothing is re-created. So a selection of the text survives everything that happens during
// the speech (marks arriving, the loading going on). The word being spoken and the word under the
// cursor are marked with the CSS Custom Highlight API, which paints ranges without touching the DOM.
type Registry = { set(name: string, highlight: unknown): void; delete(name: string): void };
const highlights = (): Registry | undefined => (CSS as unknown as { highlights?: Registry }).highlights;
const newHighlight = (...ranges: Range[]) => new (window as unknown as { Highlight: new (...ranges: Range[]) => unknown }).Highlight(...ranges);

// Several texts may be on the page (the history): a highlight is cleared only by the text that set it.
const owners = new Map<string, object>();
function setHighlight(name: string, range: Range | null, owner: object) {
  const registry = highlights();
  if (!registry) return;
  if (range) { registry.set(name, newHighlight(range)); owners.set(name, owner); }
  else if (owners.get(name) === owner) { registry.delete(name); owners.delete(name); }
}

/** The character of the text under a point of the screen. */
function offsetAt(text: HTMLElement, x: number, y: number): number | undefined {
  const node = text.firstChild;
  if (!node) return undefined;
  const document_ = document as Document & { caretPositionFromPoint?(x: number, y: number): { offsetNode: Node; offset: number } | null };
  const position = document_.caretPositionFromPoint?.(x, y);
  const found = position ? { node: position.offsetNode, offset: position.offset } : (() => {
    const range = document.caretRangeFromPoint?.(x, y);
    return range ? { node: range.startContainer, offset: range.startOffset } : null;
  })();
  return found && found.node === node ? found.offset : undefined;
}

/** The tracks are not the text's background: a selection tints the text's whole line, and
 * a track inside it would be tinted too. They are drawn above, from the measured lines of
 * each sentence (a sentence wraps, so it has a piece per line). */
function useTrackLines(box: React.RefObject<HTMLDivElement | null>, sentences: readonly Span[], rangeOf: (start: number, end: number) => Range | null, version: unknown) {
  const [lines, setLines] = useState<Line[][]>([]);
  const measure = useCallback(() => {
    const frame = box.current?.getBoundingClientRect();
    if (!frame) return;
    const next = sentences.map(sentence => {
      const range = rangeOf(sentence.start, sentence.end);
      return range ? [...range.getClientRects()].filter(rect => rect.width > 0).map(rect => ({ left: rect.left - frame.left, top: rect.bottom - frame.top, width: rect.width })) : [];
    });
    setLines(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
  }, [box, sentences, rangeOf]);
  useLayoutEffect(measure, [measure, version]);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [box, measure]);
  return lines;
}

/** The text of a speech step. Under every loaded sentence runs its track, as under the transcription:
 * it wraps with the text, the played part is filled, the playing sentence is brighter, and a
 * light shows where the next track is still to come. The word being spoken is marked, a click
 * on a word (or on a track) moves the speech there. */
export function SpeechTextView({ body, audio, marks, loading = false, done = !audio, onSeek }: {
  body: string; audio?: SpeechAudio | null; marks: readonly SpeechMark[]; loading?: boolean;
  // After the speech the whole text is spoken: every track stays, filled.
  done?: boolean; onSeek?(seconds: number): void;
}) {
  const owner = useRef({}).current;
  const playing = useSpeechTime(audio ?? undefined);
  const time = done ? Infinity : playing;
  // Only the text being listened to marks its word (the audio has been started).
  const listening = !!audio && (!audio.paused || playing > 0);
  const box = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLSpanElement>(null);
  const [selecting, setSelecting] = useState(false);
  const [hoveredSentence, setHoveredSentence] = useState<number | null>(null);
  const selectingRef = useRef(false);
  const words = useMemo(() => locate(body, marks, 'WordBoundary'), [body, marks]);
  const sentences = useMemo(() => locate(body, marks, 'SentenceBoundary'), [body, marks]);
  const rangeOf = useCallback((start: number, end: number) => {
    const node = text.current?.firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE) return null;
    const range = document.createRange();
    range.setStart(node, Math.min(start, (node as Text).length));
    range.setEnd(node, Math.min(end, (node as Text).length));
    return range;
  }, []);
  const lines = useTrackLines(box, sentences, rangeOf, `${body}|${marks.length}|${loading}`);
  let current = -1;
  if (!done && listening) words.forEach((word, index) => { if (word.from <= time) current = index; });
  const currentSentence = !done && listening ? sentences.findIndex(sentence => sentence.from <= time && time < sentence.to) : -1;

  // The spoken word.
  useEffect(() => {
    const word = current >= 0 ? words[current] : undefined;
    setHighlight('speech-current', word ? rangeOf(word.start, word.end) : null, owner);
    return () => setHighlight('speech-current', null, owner);
  }, [current, words, rangeOf, owner]);
  useEffect(() => () => setHighlight('speech-hover', null, owner), [owner]);

  // Keep playback tracks transparent to the pointer while dragging a text selection,
  // so crossing a track never switches the cursor or resets the selection.
  useEffect(() => {
    const element = box.current;
    const scope = element?.closest('.overlay-step-body, .history-speech-text') ?? element;
    if (!element || !scope) return;
    const stop = () => {
      if (!selectingRef.current) return;
      selectingRef.current = false;
      element.classList.remove('speech-text--selecting');
      setSelecting(false);
    };
    const start = (event: Event) => {
      const pointer = event as PointerEvent;
      if (pointer.button !== 0) return;
      const target = pointer.target as Element | null;
      if (target?.closest('.speech-bar, .overlay-text-resize-handle')) return;
      selectingRef.current = true;
      element.classList.add('speech-text--selecting');
      setSelecting(true);
      setHoveredSentence(null);
      setHighlight('speech-hover', null, owner);
    };
    const checkButtons = (event: Event) => {
      if (selectingRef.current && ((event as PointerEvent).buttons & 1) === 0) stop();
    };
    scope.addEventListener('pointerdown', start, true);
    window.addEventListener('pointermove', checkButtons, true);
    window.addEventListener('pointerup', stop, true);
    window.addEventListener('mouseup', stop, true);
    window.addEventListener('pointercancel', stop, true);
    window.addEventListener('blur', stop);
    return () => {
      scope.removeEventListener('pointerdown', start, true);
      window.removeEventListener('pointermove', checkButtons, true);
      window.removeEventListener('pointerup', stop, true);
      window.removeEventListener('mouseup', stop, true);
      window.removeEventListener('pointercancel', stop, true);
      window.removeEventListener('blur', stop);
      stop();
    };
  }, [owner]);

  // A new speech follows the voice again.
  useEffect(() => { if (!marks.length) delete scrollFrame(box.current)?.dataset.userScrolled; }, [marks.length]);
  // Keeps the spoken word (or active sentence when word marks are absent) in view, unless the user has scrolled it.
  useEffect(() => {
    const anchor = current >= 0 ? words[current] : currentSentence >= 0 ? sentences[currentSentence] : undefined;
    const frame = scrollFrame(box.current);
    const rect = anchor && rangeOf(anchor.start, anchor.end)?.getBoundingClientRect();
    if (!rect || !frame || frame.dataset.userScrolled) return;
    const area = frame.getBoundingClientRect();
    const top = rect.top - area.top + frame.scrollTop, bottom = rect.bottom - area.top + frame.scrollTop;
    if (top < frame.scrollTop || bottom > frame.scrollTop + frame.clientHeight) frame.scrollTop = Math.max(0, top - frame.clientHeight / 3);
  }, [current, currentSentence, words, sentences, rangeOf]);

  const targetAt = (event: React.MouseEvent<HTMLElement>) => {
    const offset = offsetAt(event.currentTarget, event.clientX, event.clientY);
    if (offset === undefined) return undefined;
    if (words.length) {
      const word = words.find(item => offset >= item.start && offset < item.end);
      return word ? { start: word.start, end: word.end, time: word.from, sentenceIndex: null as number | null } : undefined;
    }
    const sentenceIndex = sentences.findIndex(item => offset >= item.start && offset < item.end);
    if (sentenceIndex < 0) return undefined;
    const sentence = sentences[sentenceIndex];
    // Snap to the word under the cursor so clicking the first word lands on exact sentence.from
    // and clicking mid-sentence seeks proportionally right where the progress bar sits underneath.
    let start = offset;
    let end = offset;
    if (!/\s/.test(body[offset] ?? '')) {
      while (start > sentence.start && !/\s/.test(body[start - 1])) start--;
      while (end < sentence.end && !/\s/.test(body[end])) end++;
    }
    const fraction = Math.max(0, Math.min(1, (start - sentence.start) / Math.max(1, sentence.end - sentence.start)));
    return { start, end, time: timeAtFill(sentence, words, fraction), sentenceIndex };
  };
  const fills = sentences.map(sentence => sentenceFill(sentence, words, time));
  const sentenceAt = sentences.find(sentence => sentence.from <= time && time < sentence.to);
  const hovered = audio && !selecting ? hoveredSentence : null;
  const last = lines[sentences.length - 1]?.at(-1);
  return <div ref={box} className={`speech-text${audio ? ' speech-text--seekable' : ''}${selecting ? ' speech-text--selecting' : ''}`}
    onMouseLeave={() => setHoveredSentence(null)}>
    <span ref={text}
      onMouseMove={audio ? event => {
        if (selectingRef.current || (event.buttons & 1) !== 0) {
          setHighlight('speech-hover', null, owner);
          setHoveredSentence(null);
          return;
        }
        const target = targetAt(event);
        setHighlight('speech-hover', target && target.end > target.start ? rangeOf(target.start, target.end) : null, owner);
        if (!words.length) setHoveredSentence(target?.sentenceIndex ?? null);
      } : undefined}
      onMouseLeave={event => {
        setHighlight('speech-hover', null, owner);
        if (!words.length && !(event.relatedTarget as Element | null)?.closest('.speech-bar')) setHoveredSentence(null);
      }}
      onClick={audio ? event => { const target = targetAt(event); if (target && window.getSelection()?.isCollapsed !== false) onSeek?.(target.time); } : undefined}>{body}</span>
    <div className="speech-bars" aria-hidden="true">
      {sentences.map((sentence, index) => {
        const pieces = lines[index] ?? [];
        const total = pieces.reduce((sum, piece) => sum + piece.width, 0);
        let before = 0;
        return pieces.map((piece, line) => {
          const start = before;
          before += piece.width;
          const filled = Math.max(0, Math.min(piece.width, (fills[index] ?? 0) / 100 * total - start));
          return <div key={`${index}-${line}`}
            className={`speech-bar${sentence === sentenceAt ? ' speech-bar--current' : ''}${hovered === index ? ' speech-bar--hovered' : ''}`}
            style={{ left: piece.left, top: piece.top + 1, width: piece.width }}
            onMouseEnter={audio ? () => setHoveredSentence(index) : undefined}
            onMouseLeave={audio ? () => setHoveredSentence(prev => prev === index ? null : prev) : undefined}
            onPointerDown={audio ? event => {
              const bar = event.currentTarget.getBoundingClientRect();
              if (total) onSeek?.(timeAtFill(sentence, words, Math.max(0, Math.min(1, (start + event.clientX - bar.left) / total))));
            } : undefined}>
            <div className="speech-bar-fill" style={{ width: filled }} />
          </div>;
        });
      })}
      {loading && last && <div className="speech-bar speech-bar--next" title="Звук ещё загружается: здесь появится следующая полоса"
        style={{ left: Math.min(last.left + last.width + 6, (box.current?.clientWidth ?? Infinity) - 26), top: last.top + 1 }} />}
    </div>
  </div>;
}

/** The overlay's text of a speech step: the speech that plays now and its marks. */
export default function SpeechText({ body }: { body: string }) {
  const audio = useActiveSpeech();
  return <SpeechTextView body={body} audio={audio} marks={useSpeechMarks()} loading={useSpeechLoading()} done={!audio}
    onSeek={seconds => { if (audio) seekTo(audio, seconds); }} />;
}

/** The nearest ancestor that scrolls: the frame the text is kept in view of. */
function scrollFrame(element: HTMLElement | null): HTMLElement | null {
  for (let parent = element?.parentElement; parent; parent = parent.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}
