import type { OverlayConfig, OverlayState } from './config';
import { saveOverlayMaxWidthPercent, saveOverlayPosition } from './config';
import { invokeCommand } from './tauri-commands';
import type { Window as TauriWindow } from '@tauri-apps/api/window';

type Invoke = typeof import('@tauri-apps/api/core').invoke;

export interface OverlayWidthDragSession {
  move(pointer: { clientX: number; screenX?: number }): number | null;
  finish(): Promise<number | null>;
  cancel(): Promise<void>;
}

interface OverlayWindowDependencies {
  container: HTMLElement;
  dragHandle: HTMLElement;
  skeletonPreview: HTMLElement;
  getConfig(): OverlayConfig;
  getState(): OverlayState;
  getInvoke(): Invoke | null;
  settleResize?(): Promise<void>;
  isPinned?(): boolean;
}

export interface OverlayWindowController {
  readonly window: TauriWindow | null;
  readonly previewActive: boolean;
  readonly preserveCenterOnResize: boolean;
  readonly anchorRightOnResize: boolean;
  beginWidthResize(edge: 'left' | 'right', pointer: { clientX: number; screenX?: number }): OverlayWidthDragSession | null;
  initialize(window: TauriWindow): Promise<void>;
  restoreSavedPosition(): Promise<void>;
  initializeBrowser(): void;
  previewWidth(percent: number | null): Promise<void>;
  syncMonitorTracking(): void;
  finishPreviewResize(): void;
  updateMaxWidth(): Promise<void>;
  scheduleMaxWidthUpdate(): void;
  moveToCursorMonitor(reset?: boolean): Promise<boolean>;
  keepWithinMonitor(): Promise<void>;
}

export function createOverlayWindowController(dependencies: OverlayWindowDependencies): OverlayWindowController {
  const { container, dragHandle, skeletonPreview } = dependencies;
  let nativeWindow: TauriWindow | null = null;
  let maxWidthFrame: number | null = null;
  let maxWidthUpdateGeneration = 0;
  let monitorTrackingTimer: number | null = null;
  let widthPreviewActive = false;
  let widthPreviewFinishing = false;
  let previewGeneration = 0;
  let cachedMonitorWidth = 0;
  let cachedMonitorWorkArea: { left: number; width: number; scale: number } | undefined;
  let previewPercent = 50;
  let monitorMoveInProgress = false;
  let browserCenterX: number | null = null;
  let browserPreviewOriginalLeft: string | undefined;
  let previewHorizontalFraction = 0.5;
  let nativePreviewAnchor: { centerX: number; y: number } | undefined;
  let windowVisibilityQueue: Promise<void> = Promise.resolve();
  let nativeDragInProgress = false;
  type WidthDragState = {
    edge: 'left' | 'right';
    startClientX: number;
    startScreenX: number;
    useScreenX: boolean;
    startWidth: number;
    monitorWidth: number;
    availableWidth: number;
    minWidth: number;
    maxWidth: number;
    browserAnchorLeft: number;
    browserAnchorRight: number;
    activated: boolean;
    lastPercent: number;
  };
  let widthDragState: WidthDragState | null = null;
  let finishingWidthDrag: { anchorRight: boolean; browserAnchorLeft: number; browserAnchorRight: number } | null = null;

  function config() {
    return dependencies.getConfig();
  }

  function syncMonitorTracking() {
    const shouldTrack = !!nativeWindow
      && !widthPreviewActive
      && !widthDragState?.activated
      && !dependencies.isPinned?.()
      && config().overlayFollowCursorMonitor
      && (dependencies.getState() !== 'idle' || widthPreviewActive);
    if (shouldTrack && monitorTrackingTimer === null) {
      monitorTrackingTimer = window.setInterval(() => { void moveToCursorMonitor(); }, 200);
    } else if (!shouldTrack && monitorTrackingTimer !== null) {
      window.clearInterval(monitorTrackingTimer);
      monitorTrackingTimer = null;
    }
  }

  function setPreviewWindowVisibility(visible: boolean): Promise<void> {
    if (!nativeWindow) return Promise.resolve();
    const targetWindow = nativeWindow;
    const operation = windowVisibilityQueue.then(async () => {
      if (widthPreviewActive !== visible) return;
      try {
        if (visible) await targetWindow.show();
        else await targetWindow.hide();
      } catch (error) {
        console.warn(`Не удалось ${visible ? 'показать' : 'скрыть'} окно предпросмотра оверлея:`, error);
      }
    });
    windowVisibilityQueue = operation.catch(() => {});
    return operation;
  }

  function setPreviewCursorEventsIgnored(ignored: boolean): Promise<void> {
    if (!nativeWindow) return Promise.resolve();
    const targetWindow = nativeWindow;
    const operation = windowVisibilityQueue.then(async () => {
      if (widthPreviewActive !== ignored) return;
      try {
        await targetWindow.setIgnoreCursorEvents(ignored);
      } catch (error) {
        console.warn('Не удалось переключить прозрачность курсора предпросмотра:', error);
      }
    });
    windowVisibilityQueue = operation.catch(() => {});
    return operation;
  }

  function scheduleMaxWidthUpdate() {
    if (maxWidthFrame !== null) window.cancelAnimationFrame(maxWidthFrame);
    maxWidthFrame = window.requestAnimationFrame(() => {
      maxWidthFrame = null;
      void updateMaxWidth();
    });
  }

  async function updateMaxWidth() {
    const generation = ++maxWidthUpdateGeneration;
    const configuredPercent = Number(config().overlayMaxWidthPercent);
    const percent = Number.isFinite(configuredPercent)
      ? Math.max(0, Math.min(100, configuredPercent))
      : 50;
    let monitorWidth = nativeWindow ? window.screen.width : window.innerWidth;
    let monitorHeight = nativeWindow ? window.screen.availHeight : window.innerHeight;
    let availableWidth = monitorWidth;
    if (nativeWindow) {
      try {
        const { currentMonitor } = await import('@tauri-apps/api/window');
        const monitor = await currentMonitor();
        if (monitor && monitor.scaleFactor > 0) {
          monitorWidth = monitor.size.width / monitor.scaleFactor;
          const area = monitor.workArea;
          monitorHeight = area.size.height / monitor.scaleFactor;
          availableWidth = area.size.width / monitor.scaleFactor;
          cachedMonitorWidth = monitorWidth;
          cachedMonitorWorkArea = { left: area.position.x, width: area.size.width, scale: monitor.scaleFactor };
        }
      } catch (error) {
        console.warn('Не удалось определить монитор оверлея:', error);
      }
    }
    if (generation !== maxWidthUpdateGeneration) return;
    if (widthDragState?.activated) return;
    const maxWidth = percent === 0 ? availableWidth : Math.min(availableWidth, monitorWidth * percent / 100);
    container.style.setProperty('--overlay-max-width', `${maxWidth}px`);
    container.style.setProperty('--overlay-max-height', `${monitorHeight}px`);
    if (widthPreviewActive) applyPreviewGeometry(monitorWidth);
  }

  function applyPreviewGeometry(monitorWidth: number) {
    const area = cachedMonitorWorkArea;
    const viewportWidth = nativeWindow && area ? area.width / area.scale : monitorWidth;
    const previewWidth = Math.min(viewportWidth, monitorWidth * previewPercent / 100);
    container.style.setProperty('--overlay-max-width', `${previewPercent === 0 ? viewportWidth : previewWidth}px`);
    container.style.setProperty('--overlay-preview-width', `${previewWidth}px`);
    container.style.setProperty('--overlay-preview-viewport-width', `${viewportWidth}px`);
    container.style.setProperty('--overlay-preview-left', `${Math.max(0, viewportWidth - previewWidth) * previewHorizontalFraction}px`);
    container.style.setProperty('--overlay-preview-before', `${previewHorizontalFraction}fr`);
    container.style.setProperty('--overlay-preview-after', `${1 - previewHorizontalFraction}fr`);
    if (!nativeWindow) container.style.left = '0px';
  }

  async function previewWidth(percent: number | null) {
    const generation = ++previewGeneration;
    if (percent === null) {
      if (!widthPreviewActive && !widthPreviewFinishing && !nativeWindow) return;
      widthPreviewActive = false;
      syncMonitorTracking();
      widthPreviewFinishing = true;
      const idle = dependencies.getState() === 'idle';
      // Содержимое скрывается независимо от завершения нативного hide().
      // Снятие класса превью не должно возвращать обычный оверлей в кадр.
      container.classList.toggle('overlay-content-hidden', !!nativeWindow && idle);
      container.classList.remove('overlay-width-preview');
      if (!nativeWindow && browserPreviewOriginalLeft !== undefined) {
        container.style.left = browserPreviewOriginalLeft;
        browserPreviewOriginalLeft = undefined;
      }
      container.style.removeProperty('--overlay-preview-width');
      container.style.removeProperty('--overlay-preview-viewport-width');
      container.style.removeProperty('--overlay-preview-left');
      container.style.removeProperty('--overlay-preview-before');
      container.style.removeProperty('--overlay-preview-after');
      skeletonPreview.classList.add('hidden');
      if (nativeWindow && idle) await setPreviewWindowVisibility(false);
      await setPreviewCursorEventsIgnored(false);
      if (generation !== previewGeneration || widthPreviewActive) return;
      await updateMaxWidth();
      await dependencies.settleResize?.();
      if (generation !== previewGeneration || widthPreviewActive) return;
      await keepWithinMonitor();
      if (generation === previewGeneration && !widthPreviewActive) nativePreviewAnchor = undefined;
      return;
    }

    const safePercent = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 50;
    const shouldShowWindow = !widthPreviewActive;
    previewPercent = safePercent;
    if (!widthPreviewActive) {
      if (nativeWindow) {
        const [position, size] = await Promise.all([nativeWindow.outerPosition(), nativeWindow.outerSize()]);
        if (generation !== previewGeneration) return;
        nativePreviewAnchor = { centerX: position.x + size.width / 2, y: position.y };
        const area = cachedMonitorWorkArea;
        const freeWidth = (area?.width ?? window.screen.width) - size.width;
        previewHorizontalFraction = freeWidth > 0
          ? Math.max(0, Math.min(1, (position.x - (area?.left ?? 0)) / freeWidth)) : 0.5;
      }
      const rect = container.getBoundingClientRect();
      if (!nativeWindow) {
        browserPreviewOriginalLeft = container.style.left;
        const freeWidth = window.innerWidth - rect.width;
        previewHorizontalFraction = freeWidth > 0
          ? Math.max(0, Math.min(1, rect.left / freeWidth)) : 0.5;
      }
    }
    widthPreviewFinishing = false;
    widthPreviewActive = true;
    syncMonitorTracking();
    container.classList.add('overlay-width-preview');
    skeletonPreview.classList.remove('hidden');

    const applyPreviewWidth = (monitorWidth: number) => {
      if (generation !== previewGeneration || !widthPreviewActive) return;
      applyPreviewGeometry(monitorWidth);
    };

    applyPreviewWidth(nativeWindow ? cachedMonitorWidth || window.screen.width : window.innerWidth);
    if (nativeWindow && shouldShowWindow) {
      void setPreviewCursorEventsIgnored(true);
      await dependencies.settleResize?.();
      if (generation !== previewGeneration || !widthPreviewActive) return;
      await keepWithinMonitor();
      if (generation !== previewGeneration || !widthPreviewActive) return;
      void setPreviewWindowVisibility(true);
    }
    if (nativeWindow && !cachedMonitorWidth) {
      try {
        const { currentMonitor } = await import('@tauri-apps/api/window');
        const monitor = await currentMonitor();
        if (monitor && monitor.scaleFactor > 0) {
          cachedMonitorWidth = monitor.size.width / monitor.scaleFactor;
          cachedMonitorWorkArea = { left: monitor.workArea.position.x, width: monitor.workArea.size.width, scale: monitor.scaleFactor };
          applyPreviewWidth(cachedMonitorWidth);
        }
      } catch (error) {
        console.warn('Не удалось определить монитор для превью оверлея:', error);
      }
    }
  }

  function initializeBrowser() {
    const position = config().position;
    container.style.position = 'fixed';
    if (position) {
      container.style.left = `${position.x}px`;
      container.style.top = `${position.y}px`;
    } else {
      container.style.left = `${Math.max(10, (window.innerWidth - 360) / 2)}px`;
      container.style.top = `${Math.max(10, window.innerHeight - 280)}px`;
    }
    const initialRect = container.getBoundingClientRect();
    browserCenterX = position?.centerX ?? initialRect.left + initialRect.width / 2;
    container.style.left = `${browserCenterX - initialRect.width / 2}px`;
    void updateMaxWidth();

    const keepContainerInViewport = () => {
      const rect = container.getBoundingClientRect();
      const maxTop = Math.max(0, window.innerHeight - rect.height);
      const activeAnchor = widthDragState?.activated
        ? { anchorRight: widthDragState.edge === 'left', browserAnchorLeft: widthDragState.browserAnchorLeft, browserAnchorRight: widthDragState.browserAnchorRight }
        : finishingWidthDrag;
      let nextLeft: number;
      if (activeAnchor) {
        const desiredLeft = activeAnchor.anchorRight
          ? activeAnchor.browserAnchorRight - rect.width
          : activeAnchor.browserAnchorLeft;
        nextLeft = Math.min(Math.max(0, desiredLeft), Math.max(0, window.innerWidth - rect.width));
      } else {
        const centerX = browserCenterX ?? rect.left + rect.width / 2;
        nextLeft = Math.min(Math.max(0, centerX - rect.width / 2), Math.max(0, window.innerWidth - rect.width));
      }
      container.style.left = `${nextLeft}px`;
      container.style.top = `${Math.min(Math.max(0, rect.top), maxTop)}px`;
    };
    new ResizeObserver(keepContainerInViewport).observe(container);
    window.addEventListener('resize', () => {
      scheduleMaxWidthUpdate();
      keepContainerInViewport();
    });
  }

  async function moveToCursorMonitor(reset = false) {
    if (dependencies.isPinned?.() || widthDragState !== null) return false;
    const invoke = dependencies.getInvoke();
    if (!invoke) {
      if (!reset) return false;
      const rect = container.getBoundingClientRect();
      browserCenterX = window.innerWidth / 2;
      container.style.left = `${Math.max(0, browserCenterX - rect.width / 2)}px`;
      container.style.top = `${Math.max(0, window.innerHeight - rect.height - 24)}px`;
      if (widthPreviewActive) browserPreviewOriginalLeft = container.style.left;
      await updateMaxWidth();
      return true;
    }
    if (monitorMoveInProgress || nativeDragInProgress) return false;
    monitorMoveInProgress = true;
    try {
      const moved = await invokeCommand(invoke, 'position_overlay_on_cursor_monitor', { reset });
      if (moved) {
        await updateMaxWidth();
        if (widthPreviewActive) {
          applyPreviewGeometry(cachedMonitorWidth);
        }
      }
      return moved;
    } catch (error) {
      console.warn('Ошибка вызова position_overlay_on_cursor_monitor:', error);
      return false;
    } finally {
      monitorMoveInProgress = false;
    }
  }

  async function keepWithinMonitor() {
    if (!nativeWindow) return;
    try {
      const [{ PhysicalPosition }, { availableMonitors, monitorFromPoint }] = await Promise.all([
        import('@tauri-apps/api/dpi'),
        import('@tauri-apps/api/window'),
      ]);
      const [position, size] = await Promise.all([nativeWindow.outerPosition(), nativeWindow.outerSize()]);
      const centerX = position.x + size.width / 2;
      const centerY = position.y + size.height / 2;
      let monitor = await monitorFromPoint(centerX, centerY);
      if (!monitor) {
        const monitors = await availableMonitors();
        const closest = monitors.reduce<{ monitor: (typeof monitors)[number]; distance: number } | null>((nearest, candidate) => {
          const area = candidate.workArea;
          const right = area.position.x + area.size.width;
          const bottom = area.position.y + area.size.height;
          const dx = Math.max(area.position.x - centerX, 0, centerX - right);
          const dy = Math.max(area.position.y - centerY, 0, centerY - bottom);
          const distance = dx * dx + dy * dy;
          return !nearest || distance < nearest.distance ? { monitor: candidate, distance } : nearest;
        }, null);
        monitor = closest?.monitor ?? null;
      }
      if (!monitor) return;

      const area = monitor.workArea;
      const minX = area.position.x;
      const minY = area.position.y;
      const maxX = Math.max(minX, minX + area.size.width - size.width);
      const maxY = Math.max(minY, minY + area.size.height - size.height);
      const targetX = nativePreviewAnchor ? nativePreviewAnchor.centerX - size.width / 2 : position.x;
      const targetY = nativePreviewAnchor?.y ?? position.y;
      const x = Math.min(Math.max(Math.round(targetX), minX), maxX);
      const y = Math.min(Math.max(targetY, minY), maxY);
      if (x !== position.x || y !== position.y) await nativeWindow.setPosition(new PhysicalPosition(x, y));
    } catch (error) {
      console.warn('Не удалось удержать оверлей в пределах монитора:', error);
    }
  }

  async function initialize(native: TauriWindow) {
    nativeWindow = native;
    await dependencies.settleResize?.();
    const settings = config();
    if (settings.position) {
      try {
        await restoreSavedPosition();
      } catch (error) {
        console.warn('Не удалось восстановить сохраненную позицию:', error);
        await moveToCursorMonitor();
      }
    } else {
      await moveToCursorMonitor();
    }

    await keepWithinMonitor();
    // Старые координаты левого края переводим в центр один раз после начального resize.
    if (settings.position?.centerX === undefined) {
      await persistNativePosition();
    }
    const invoke = dependencies.getInvoke();
    if (invoke) {
      try {
        await invokeCommand(invoke, 'remember_overlay_position');
      } catch (error) {
        console.warn('Не удалось сохранить исходную относительную позицию оверлея:', error);
      }
    }
    await updateMaxWidth();
    await nativeWindow.onResized(() => {
      // resize_overlay_to_content already clamps normal resizes natively.
      // Only width previews need their separate fixed anchor restored here.
      if (widthPreviewActive || widthPreviewFinishing) void keepWithinMonitor();
    });
    try {
      await nativeWindow.onMoved(() => {
        // Событие также приходит после resize, восстановления и смены монитора.
        // Сохраняем координаты только по окончании явного перетаскивания.
        scheduleMaxWidthUpdate();
      });
    } catch (error) {
      console.warn('Ошибка подписки onMoved:', error);
    }
  }

  async function restoreSavedPosition() {
    const position = config().position;
    if (!position) return;
    if (!nativeWindow) {
      const rect = container.getBoundingClientRect();
      browserCenterX = position.centerX ?? position.x + rect.width / 2;
      const x = browserCenterX - rect.width / 2;
      container.style.left = `${Math.min(Math.max(0, x), Math.max(0, window.innerWidth - rect.width))}px`;
      container.style.top = `${Math.min(Math.max(0, position.y), Math.max(0, window.innerHeight - rect.height))}px`;
      await updateMaxWidth();
      return;
    }
    try {
      const { PhysicalPosition } = await import('@tauri-apps/api/dpi');
      const size = await nativeWindow.outerSize();
      const x = position.centerX === undefined ? position.x : Math.round(position.centerX - size.width / 2);
      await nativeWindow.setPosition(new PhysicalPosition(x, position.y));
      await keepWithinMonitor();
      await updateMaxWidth();
    } catch (error) {
      console.warn('Не удалось восстановить сохранённую позицию оверлея:', error);
    }
  }

  dragHandle.addEventListener('mousedown', async event => {
    if (event.button !== 0 || nativeDragInProgress || widthDragState !== null) return;
    if (event.target && event.target instanceof Element && !event.target.closest('.overlay-header')) return;
    // Content and errors remain selectable; status titles, speech timer, and empty header space drag the overlay.
    if (event.target && event.target instanceof Element && event.target.closest('.overlay-step-body, .overlay-step-error, .speech-rate-stepper, .overlay-width-resize-handle, .overlay-text-resize-handle, button, input, select, textarea')) return;
    const invoke = dependencies.getInvoke();
    if (nativeWindow && invoke) {
      nativeDragInProgress = true;
      try {
        await invokeCommand(invoke, 'start_overlay_dragging');
        // Нативное перетаскивание может не доставить mouseup в WebView.
        while (await invokeCommand(invoke, 'is_overlay_dragging')) {
          await new Promise<void>(resolve => window.setTimeout(resolve, 50));
        }
        await updateMaxWidth();
        await dependencies.settleResize?.();
        await keepWithinMonitor();
        await invokeCommand(invoke, 'remember_overlay_position');
        await persistNativePosition();
      } catch (error) {
        console.warn('Не удалось переместить окно overlay:', error);
      } finally {
        nativeDragInProgress = false;
      }
      return;
    }
    startBrowserDrag(event);
  });

  async function persistNativePosition() {
    if (!nativeWindow) return;
    const [position, size] = await Promise.all([nativeWindow.outerPosition(), nativeWindow.outerSize()]);
    const saved = { x: position.x, y: position.y, centerX: position.x + size.width / 2 };
    config().position = saved;
    saveOverlayPosition(saved);
  }

  function startBrowserDrag(event: MouseEvent) {
    const startX = event.clientX;
    const startY = event.clientY;
    const rect = container.getBoundingClientRect();
    const initLeft = rect.left;
    const initTop = rect.top;
    container.style.position = 'fixed';
    container.style.left = `${initLeft}px`;
    container.style.top = `${initTop}px`;
    container.style.margin = '0';

    function onMouseMove(moveEvent: MouseEvent) {
      container.style.left = `${Math.max(0, initLeft + moveEvent.clientX - startX)}px`;
      container.style.top = `${Math.max(0, initTop + moveEvent.clientY - startY)}px`;
    }
    function onMouseUp() {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      const updatedRect = container.getBoundingClientRect();
      browserCenterX = updatedRect.left + updatedRect.width / 2;
      const saved = { x: updatedRect.left, y: updatedRect.top, centerX: browserCenterX };
      config().position = saved;
      saveOverlayPosition(saved);
    }
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }

  function widthToPercent(width: number, monitorWidth: number): number {
    return Math.max(1, Math.min(100, Math.round((width / Math.max(1, monitorWidth)) * 1000) / 10));
  }

  function beginWidthResize(edge: 'left' | 'right', pointer: { clientX: number; screenX?: number }): OverlayWidthDragSession | null {
    if (widthPreviewActive || nativeDragInProgress || widthDragState !== null || finishingWidthDrag !== null) return null;
    const rect = container.getBoundingClientRect();
    const startWidth = rect.width > 0 ? rect.width : 260;
    const scale = cachedMonitorWorkArea?.scale ?? 1;
    const areaWidth = nativeWindow && cachedMonitorWorkArea
      ? cachedMonitorWorkArea.width / scale
      : (nativeWindow ? window.screen.width : window.innerWidth);
    const areaLeft = nativeWindow && cachedMonitorWorkArea ? cachedMonitorWorkArea.left / scale : 0;
    const areaRight = areaLeft + areaWidth;
    const monitorWidth = Math.max(1, nativeWindow ? (cachedMonitorWidth || window.screen.width) : window.innerWidth);
    const availableWidth = Math.max(1, areaWidth);
    const minWidth = Math.min(startWidth, Math.min(availableWidth, Math.max(160, Math.ceil(monitorWidth * 0.1))));
    const browserAnchorLeft = rect.left;
    const browserAnchorRight = rect.left + startWidth;
    const initialMaxWidth = nativeWindow
      ? Math.max(minWidth, availableWidth)
      : Math.max(minWidth, Math.min(availableWidth, edge === 'right' ? areaRight - browserAnchorLeft : browserAnchorRight - areaLeft));

    const state: WidthDragState = {
      edge,
      startClientX: pointer.clientX,
      startScreenX: pointer.screenX ?? 0,
      useScreenX: !!nativeWindow && typeof pointer.screenX === 'number' && pointer.screenX !== 0,
      startWidth,
      monitorWidth,
      availableWidth,
      minWidth,
      maxWidth: initialMaxWidth,
      browserAnchorLeft,
      browserAnchorRight,
      activated: false,
      lastPercent: widthToPercent(startWidth, monitorWidth),
    };
    widthDragState = state;

    if (nativeWindow) {
      const targetWindow = nativeWindow;
      void (async () => {
        try {
          const [{ currentMonitor }, position, size] = await Promise.all([
            import('@tauri-apps/api/window'),
            targetWindow.outerPosition(),
            targetWindow.outerSize(),
          ]);
          const monitor = await currentMonitor();
          if (widthDragState !== state) return;
          if (monitor && monitor.scaleFactor > 0) {
            cachedMonitorWidth = monitor.size.width / monitor.scaleFactor;
            cachedMonitorWorkArea = {
              left: monitor.workArea.position.x,
              width: monitor.workArea.size.width,
              scale: monitor.scaleFactor,
            };
            state.monitorWidth = Math.max(1, cachedMonitorWidth);
            state.availableWidth = Math.max(1, monitor.workArea.size.width / monitor.scaleFactor);
          }
          const activeScale = cachedMonitorWorkArea?.scale ?? 1;
          const activeAreaLeft = cachedMonitorWorkArea ? cachedMonitorWorkArea.left / activeScale : 0;
          const activeAreaRight = activeAreaLeft + state.availableWidth;
          const winLeft = position.x / activeScale;
          const winRight = (position.x + size.width) / activeScale;
          state.minWidth = Math.min(state.startWidth, Math.min(state.availableWidth, Math.max(160, Math.ceil(state.monitorWidth * 0.1))));
          state.maxWidth = Math.max(
            state.minWidth,
            Math.min(state.availableWidth, state.edge === 'right' ? activeAreaRight - winLeft : winRight - activeAreaLeft),
          );
        } catch (error) {
          console.warn('Не удалось уточнить границы монитора при изменении ширины оверлея:', error);
        }
      })();
    }

    const cleanupVisual = () => {
      container.classList.remove('overlay-width-resizing');
      container.style.removeProperty('--overlay-drag-width');
    };

    return {
      move(nextPointer) {
        if (widthDragState !== state) return null;
        if (nativeWindow && !state.useScreenX && typeof nextPointer.screenX === 'number'
          && (nextPointer.screenX !== 0 || state.startScreenX !== 0)) {
          state.useScreenX = true;
        }
        const deltaX = state.useScreenX
          ? (nextPointer.screenX ?? nextPointer.clientX) - state.startScreenX
          : nextPointer.clientX - state.startClientX;
        const signedDelta = state.edge === 'right' ? deltaX : -deltaX;
        if (!state.activated) {
          if (Math.abs(signedDelta) < 2) return null;
          state.activated = true;
          container.classList.add('overlay-width-resizing');
          syncMonitorTracking();
        }
        const targetWidth = Math.round(Math.max(state.minWidth, Math.min(state.maxWidth, state.startWidth + signedDelta)));
        const percent = widthToPercent(targetWidth, state.monitorWidth);
        state.lastPercent = percent;
        container.style.setProperty('--overlay-drag-width', `${targetWidth}px`);
        container.style.setProperty('--overlay-max-width', `${targetWidth}px`);
        if (!nativeWindow) {
          const desiredLeft = state.edge === 'left'
            ? state.browserAnchorRight - targetWidth
            : state.browserAnchorLeft;
          const clampedLeft = Math.min(Math.max(0, desiredLeft), Math.max(0, window.innerWidth - targetWidth));
          container.style.left = `${clampedLeft}px`;
          browserCenterX = clampedLeft + targetWidth / 2;
        }
        return percent;
      },
      async finish() {
        if (widthDragState !== state) return null;
        widthDragState = null;
        if (!state.activated) {
          cleanupVisual();
          return null;
        }
        const finalPercent = state.lastPercent;
        config().overlayMaxWidthPercent = finalPercent;
        saveOverlayMaxWidthPercent(finalPercent);
        finishingWidthDrag = {
          anchorRight: state.edge === 'left',
          browserAnchorLeft: state.browserAnchorLeft,
          browserAnchorRight: state.browserAnchorRight,
        };
        cleanupVisual();
        try {
          await updateMaxWidth();
          await dependencies.settleResize?.();
          if (!nativeWindow) {
            const updatedRect = container.getBoundingClientRect();
            const desiredLeft = state.edge === 'left'
              ? state.browserAnchorRight - updatedRect.width
              : state.browserAnchorLeft;
            const clampedLeft = Math.min(Math.max(0, desiredLeft), Math.max(0, window.innerWidth - updatedRect.width));
            container.style.left = `${clampedLeft}px`;
            browserCenterX = clampedLeft + updatedRect.width / 2;
            const saved = { x: clampedLeft, y: updatedRect.top, centerX: browserCenterX };
            config().position = saved;
            saveOverlayPosition(saved);
          } else {
            await keepWithinMonitor();
            const invoke = dependencies.getInvoke();
            if (invoke) {
              try {
                await invokeCommand(invoke, 'remember_overlay_position');
              } catch (error) {
                console.warn('Не удалось запомнить позицию оверлея после изменения ширины:', error);
              }
            }
            await persistNativePosition();
          }
        } finally {
          finishingWidthDrag = null;
          syncMonitorTracking();
        }
        return finalPercent;
      },
      async cancel() {
        if (widthDragState !== state) return;
        const wasActivated = state.activated;
        widthDragState = null;
        cleanupVisual();
        if (wasActivated) {
          finishingWidthDrag = {
            anchorRight: state.edge === 'left',
            browserAnchorLeft: state.browserAnchorLeft,
            browserAnchorRight: state.browserAnchorRight,
          };
          try {
            await updateMaxWidth();
            await dependencies.settleResize?.();
            await keepWithinMonitor();
          } finally {
            finishingWidthDrag = null;
          }
        }
        syncMonitorTracking();
      },
    };
  }

  return {
    get window() { return nativeWindow; },
    get previewActive() { return widthPreviewActive; },
    get preserveCenterOnResize() { return !widthDragState?.activated && finishingWidthDrag === null; },
    get anchorRightOnResize() { return (widthDragState?.activated ? widthDragState.edge === 'left' : false) || (finishingWidthDrag?.anchorRight ?? false); },
    beginWidthResize,
    initialize,
    restoreSavedPosition,
    initializeBrowser,
    previewWidth,
    syncMonitorTracking,
    finishPreviewResize() {
      if (!widthPreviewActive) widthPreviewFinishing = false;
    },
    updateMaxWidth,
    scheduleMaxWidthUpdate,
    moveToCursorMonitor,
    keepWithinMonitor,
  };
}
