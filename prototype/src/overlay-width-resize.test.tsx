// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OverlaySteps from './OverlaySteps';
import { OverlayRun } from './parallel-runs/OverlayRun';
import { OverlayWidthResizeContext, type OverlayWidthResizeHandler } from './OverlayWidthResizeHandles';

const runtimeState = vi.hoisted(() => ({ isAndroid: false }));
vi.mock('./android-runtime', () => ({
  get isAndroid() { return runtimeState.isAndroid; },
  isAndroidBubble: false,
  androidCall: vi.fn(),
  bubbleInvoke: vi.fn(),
}));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  runtimeState.isAndroid = false;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function createHandler(): {
  handler: OverlayWidthResizeHandler;
  sessions: Array<{ move: ReturnType<typeof vi.fn>; finish: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> }>;
} {
  const sessions: Array<{ move: ReturnType<typeof vi.fn>; finish: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> }> = [];
  const handler: OverlayWidthResizeHandler = {
    beginWidthResize: vi.fn(() => {
      const session = {
        move: vi.fn((pointer: { clientX: number }) => 40 + (pointer.clientX - 100) / 10),
        finish: vi.fn(async () => 50),
        cancel: vi.fn(async () => {}),
      };
      sessions.push(session);
      return session;
    }),
  };
  return { handler, sessions };
}

describe('OverlayWidthResizeHandles', () => {
  it('renders left and right handles only beside steps with a body, not header-only or standalone speech controls', () => {
    const { handler } = createHandler();
    act(() => root.render(
      <OverlayWidthResizeContext.Provider value={handler}>
        <OverlaySteps steps={[
          { id: 'header-only', title: 'Запись', status: 'running' },
          { id: 'controls-only', title: 'Озвучка', status: 'running', speech: true },
          { id: 'with-body', title: 'Вставка', status: 'success', body: 'Готовый текст' },
        ]} />
      </OverlayWidthResizeContext.Provider>,
    ));

    const steps = host.querySelectorAll('.overlay-step');
    expect(steps[0].querySelectorAll('.overlay-width-resize-handle')).toHaveLength(0);
    expect(steps[1].querySelectorAll('.overlay-width-resize-handle')).toHaveLength(0);
    expect(steps[2].querySelectorAll('.overlay-width-resize-handle')).toHaveLength(2);
    expect(steps[2].querySelector('.overlay-width-resize-handle--left')).not.toBeNull();
    expect(steps[2].querySelector('.overlay-width-resize-handle--right')).not.toBeNull();
  });

  it('drives a width resize drag session with live percent badge and cleans up on release', () => {
    const { handler, sessions } = createHandler();
    const target = document.createElement('section');
    act(() => root.render(<OverlayRun target={target} widthResize={handler} />));

    const leftHandle = host.querySelector<HTMLElement>('.overlay-width-resize-handle--body.overlay-width-resize-handle--left')!;
    expect(leftHandle).not.toBeNull();
    leftHandle.setPointerCapture = vi.fn();
    leftHandle.hasPointerCapture = () => true;
    leftHandle.releasePointerCapture = vi.fn();

    act(() => {
      leftHandle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 100, pointerId: 1, button: 0 }));
    });
    expect(handler.beginWidthResize).toHaveBeenCalledWith('left', { clientX: 100, screenX: 0 });
    expect(leftHandle.querySelector('.overlay-width-resize-badge')).toBeNull();

    act(() => {
      leftHandle.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: 150, pointerId: 1 }));
    });
    expect(sessions[0].move).toHaveBeenCalledWith({ clientX: 150, screenX: 0 });
    expect(leftHandle.classList.contains('is-dragging')).toBe(true);
    expect(leftHandle.querySelector('.overlay-width-resize-badge')?.textContent).toBe('45%');

    act(() => {
      leftHandle.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: 150, pointerId: 1, button: 0 }));
    });
    expect(sessions[0].finish).toHaveBeenCalledOnce();
    expect(leftHandle.classList.contains('is-dragging')).toBe(false);
    expect(leftHandle.querySelector('.overlay-width-resize-badge')).toBeNull();
  });

  it('does not render handles on Android or when widthResize controller is absent', () => {
    const { handler } = createHandler();
    runtimeState.isAndroid = true;
    act(() => root.render(
      <OverlayWidthResizeContext.Provider value={handler}>
        <OverlaySteps steps={[{ id: 'step', title: 'Текст', status: 'success', body: 'Привет' }]} />
      </OverlayWidthResizeContext.Provider>,
    ));
    expect(host.querySelectorAll('.overlay-width-resize-handle')).toHaveLength(0);

    runtimeState.isAndroid = false;
    act(() => root.render(
      <OverlayWidthResizeContext.Provider value={null}>
        <OverlaySteps steps={[{ id: 'step', title: 'Текст', status: 'success', body: 'Привет' }]} />
      </OverlayWidthResizeContext.Provider>,
    ));
    expect(host.querySelectorAll('.overlay-width-resize-handle')).toHaveLength(0);
  });
});
