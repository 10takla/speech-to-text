import { createContext, useContext, useRef, useState } from 'react';
import { isAndroid } from './android-runtime';
import type { OverlayWindowController, OverlayWidthDragSession } from './overlay-window';

export type OverlayWidthResizeEdge = 'left' | 'right';
export type OverlayWidthResizeHandler = Pick<OverlayWindowController, 'beginWidthResize'>;

export const OverlayWidthResizeContext = createContext<OverlayWidthResizeHandler | null>(null);

function formatPercent(percent: number): string {
  const rounded = Math.round(percent * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

export default function OverlayWidthResizeHandles({ placement }: { placement: 'step' | 'body' }) {
  const controller = useContext(OverlayWidthResizeContext);
  const drag = useRef<{ pointerId: number; edge: OverlayWidthResizeEdge; session: OverlayWidthDragSession } | null>(null);
  const [activeEdge, setActiveEdge] = useState<OverlayWidthResizeEdge | null>(null);
  const [livePercent, setLivePercent] = useState<number | null>(null);

  if (isAndroid || !controller) return null;

  const endDrag = (element: HTMLElement, pointerId: number, mode: 'finish' | 'cancel') => {
    const active = drag.current;
    if (!active || active.pointerId !== pointerId) return;
    drag.current = null;
    setActiveEdge(null);
    setLivePercent(null);
    if (element.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId);
    void (mode === 'finish' ? active.session.finish() : active.session.cancel());
  };

  return <>
    {(['left', 'right'] as const).map(edge => (
      <div
        key={edge}
        className={`overlay-width-resize-handle overlay-width-resize-handle--${edge} overlay-width-resize-handle--${placement}${activeEdge === edge ? ' is-dragging' : ''}`}
        data-edge={edge}
        role="separator"
        aria-orientation="vertical"
        aria-label={edge === 'left' ? 'Максимальная ширина оверлея (левый край)' : 'Максимальная ширина оверлея (правый край)'}
        title="Потяните, чтобы изменить ширину оверлея"
        onMouseDown={event => event.stopPropagation()}
        onPointerDown={event => {
          if (event.button !== 0 || drag.current) return;
          event.preventDefault();
          event.stopPropagation();
          const session = controller.beginWidthResize(edge, { clientX: event.clientX, screenX: event.screenX });
          if (!session) return;
          drag.current = { pointerId: event.pointerId, edge, session };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          const active = drag.current;
          if (!active || active.pointerId !== event.pointerId) return;
          event.preventDefault();
          event.stopPropagation();
          const percent = active.session.move({ clientX: event.clientX, screenX: event.screenX });
          if (percent !== null) {
            setActiveEdge(active.edge);
            setLivePercent(percent);
          }
        }}
        onPointerUp={event => endDrag(event.currentTarget, event.pointerId, 'finish')}
        onPointerCancel={event => endDrag(event.currentTarget, event.pointerId, 'cancel')}
        onLostPointerCapture={() => {
          const active = drag.current;
          if (!active) return;
          drag.current = null;
          setActiveEdge(null);
          setLivePercent(null);
          void active.session.finish();
        }}
      >
        {activeEdge === edge && livePercent !== null && (
          <span className="overlay-width-resize-badge" aria-hidden="true">{formatPercent(livePercent)}</span>
        )}
      </div>
    ))}
  </>;
}
