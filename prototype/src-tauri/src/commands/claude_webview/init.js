(() => {
  if (window.__sttWebviewInstalled) return;
  window.__sttWebviewInstalled = true;

  // 1. WebSocket hook for claude.ai voice_stream
  const OrigWS = window.WebSocket;
  if (typeof OrigWS === 'function' && !window.__sttWsHookInstalled) {
    window.__sttWsHookInstalled = true;
    const TARGET = '/api/ws/speech_to_text/voice_stream';
    let seq = 0;

    const emitWs = (detail) => {
      try {
        window.dispatchEvent(new CustomEvent('__stt_ws_event', { detail }));
      } catch {
        // ignore
      }
    };

    const extractType = (raw) => {
      if (typeof raw !== 'string') return null;
      try {
        const obj = JSON.parse(raw);
        return obj && typeof obj.type === 'string' ? obj.type : null;
      } catch {
        return null;
      }
    };

    window.WebSocket = new Proxy(OrigWS, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget);
        const urlStr = typeof args[0] === 'string' ? args[0] : String(args[0] || '');
        if (urlStr.includes(TARGET)) {
          const id = ++seq;
          ws.addEventListener('open', () => emitWs({ kind: 'open', id }));
          ws.addEventListener('message', (ev) => {
            const msgType = extractType(ev.data);
            if (msgType === 'TranscriptEndpoint' || msgType === 'TranscriptText') {
              emitWs({ kind: 'msg', id, msgType });
            }
          });
          ws.addEventListener('close', (ev) => {
            emitWs({ kind: 'close', id, code: ev.code, clean: ev.wasClean });
          });
          ws.addEventListener('error', () => emitWs({ kind: 'error', id }));
        }
        return ws;
      },
    });
  }

  // 2. Native WebView2 IPC bridge
  function post(payload) {
    if (payload && payload.event === 'error') {
      console.error('[claude-webview]', payload.error);
    }
    try {
      const serialized = JSON.stringify(Object.assign({ __stt: true }, payload));
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function') {
        window.chrome.webview.postMessage(serialized);
      } else if (window.ipc && typeof window.ipc.postMessage === 'function') {
        window.ipc.postMessage(serialized);
      }
    } catch (err) {
      console.error('[claude-webview] post failed:', payload && payload.event, err);
    }
  }

  let active = false;
  let observer = null;
  let liveObserver = null;
  let timeoutId = null;
  let lastStopAt = 0;
  let activeWsId = 0;
  let activeWsOpen = false;
  let onStopWsEvent = null;
  let lastLiveText = '';

  window.addEventListener('__stt_ws_event', (ev) => {
    const d = ev && ev.detail;
    if (!d) return;
    if (d.kind === 'open') {
      activeWsId = d.id;
      activeWsOpen = true;
    } else if (d.kind === 'close' && d.id === activeWsId) {
      activeWsOpen = false;
    }
    const sinceStop = lastStopAt && Date.now() - lastStopAt < 10000 ? ` (stop +${Date.now() - lastStopAt}ms)` : '';
    if (d.kind === 'open' || d.kind === 'close' || d.kind === 'error' || (d.kind === 'msg' && d.msgType === 'TranscriptEndpoint')) {
      const extra = d.msgType ? ` ${d.msgType}` : (d.kind === 'close' ? ` code=${d.code} clean=${d.clean}` : '');
      post({ event: 'debug', message: `ws#${d.id} ${d.kind}${sinceStop}${extra}` });
    }
    if (onStopWsEvent) onStopWsEvent(d);
  });

  function findInput() {
    return document.querySelector('div.ProseMirror[contenteditable="true"]')
      || document.querySelector('[contenteditable="true"][role="textbox"]')
      || document.querySelector('textarea');
  }

  function readText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA') return (el.value || '').trim();
    return (el.innerText || el.textContent || '').trim();
  }

  function clearInput(el) {
    if (!el) return;
    el.focus();
    if (el.tagName === 'TEXTAREA') {
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);
  }

  function buttonLabel(btn) {
    return [
      btn.getAttribute('aria-label'),
      btn.getAttribute('title'),
      btn.getAttribute('data-testid'),
      btn.textContent,
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  }

  function visibleButtonsIn(root) {
    return Array.from((root || document).querySelectorAll('button')).filter((btn) => {
      if (btn.disabled) return false;
      const rect = btn.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
  }

  function findComposerRoot() {
    const anchor = document.querySelector('[data-testid="chat-input-attach"]')
      || findInput()
      || visibleButtonsIn(document).find((b) => /отменить диктовку|cancel dictation/i.test(buttonLabel(b)));
    if (!anchor) return document.querySelector('main') || document.body;
    return anchor.closest('form')
      || anchor.closest('fieldset')
      || (anchor.parentElement && anchor.parentElement.parentElement && anchor.parentElement.parentElement.parentElement)
      || document.querySelector('main')
      || document.body;
  }

  function findStartButton() {
    const root = findComposerRoot();
    return visibleButtonsIn(root).find((btn) => {
      const label = buttonLabel(btn).toLowerCase();
      if (/cancel|discard|close|stop|finish|confirm|отмен|закрыт|заверш|останов|подтверд|attach|voice-mode|голосовой режим/.test(label)) return false;
      return /dictat|диктов/.test(label) || (/mic|микрофон/.test(label) && !/voice-mode/.test(label));
    });
  }

  function findCancelButton() {
    const root = findComposerRoot();
    return visibleButtonsIn(root).find((btn) => /отменить диктовку|cancel.*(dictat|voice|record)|discard/i.test(buttonLabel(btn)));
  }

  function findConfirmStopButton() {
    const root = findComposerRoot();
    const buttons = visibleButtonsIn(root);
    const cancelBtn = buttons.find((btn) => /отменить диктовку|cancel.*(dictat|voice|record)|discard/i.test(buttonLabel(btn)));
    if (cancelBtn) {
      const idx = buttons.indexOf(cancelBtn);
      const next = buttons[idx + 1];
      if (next && !/attach|добавить/i.test(buttonLabel(next))) return next;
    }
    return buttons.find((btn) => {
      const label = buttonLabel(btn).toLowerCase();
      if (/cancel|discard|отмен|attach|добавить|voice-mode|голосовой режим/.test(label)) return false;
      return /завершить диктовку|stop.*(dictat|voice|record)|confirm|done|finish|insert|accept|complete|останов|подтверд|встав|принять/.test(label);
    });
  }

  function isDictatingUi() {
    return Boolean(findCancelButton() || findConfirmStopButton());
  }

  function stopLiveObserver() {
    if (liveObserver) {
      liveObserver.disconnect();
      liveObserver = null;
    }
  }

  function startLiveObserver() {
    stopLiveObserver();
    lastLiveText = '';
    if (!document.body) return;
    liveObserver = new MutationObserver(() => {
      if (!active) return;
      const text = readText(findInput());
      if (text && text !== lastLiveText) {
        lastLiveText = text;
        post({ event: 'live', text });
      }
    });
    liveObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function cleanup() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    clearTimeout(timeoutId);
    timeoutId = null;
    onStopWsEvent = null;
  }

  function previewText(text) {
    return JSON.stringify(text.length > 100 ? `${text.slice(0, 100)}…` : text);
  }

  function clickStartAndConfirm(startBtn) {
    const el = findInput();
    if (el) {
      const before = readText(el);
      clearInput(el);
      const after = readText(el);
      post({
        event: 'debug',
        message: `start: clearInput before(len=${before.length})=${previewText(before)}, after(len=${after.length})=${previewText(after)}`,
      });
    } else {
      post({ event: 'debug', message: 'start: clearInput skipped (input not found)' });
    }
    const clickedAt = Date.now();
    post({ event: 'debug', message: `start: clicking ${JSON.stringify(buttonLabel(startBtn))}` });
    startBtn.click();

    const confirmStarted = () => {
      if (!isDictatingUi()) return false;
      cleanup();
      active = true;
      startLiveObserver();
      post({ event: 'debug', message: `start: dictation UI active after ${Date.now() - clickedAt}ms` });
      post({ event: 'started' });
      return true;
    };

    if (confirmStarted()) return;
    cleanup();
    observer = new MutationObserver(() => { confirmStarted(); });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    timeoutId = setTimeout(() => {
      cleanup();
      const labels = visibleButtonsIn(findComposerRoot()).map(buttonLabel).filter(Boolean);
      post({ event: 'debug', message: `start: dictation UI did not appear in 5s; buttons=${JSON.stringify(labels)}` });
      post({ event: 'error', error: 'Claude WebView не перешёл в режим диктовки. Проверьте доступ к микрофону.' });
    }, 5000);
  }

  function handleStart() {
    cleanup();
    stopLiveObserver();
    const cancelBtn = findCancelButton();
    if (cancelBtn) {
      post({ event: 'debug', message: 'start: cancelling leftover dictation before starting' });
      cancelBtn.click();
      const waitForStart = () => {
        const startBtn = findStartButton();
        if (!startBtn || findCancelButton()) return false;
        cleanup();
        clickStartAndConfirm(startBtn);
        return true;
      };
      if (waitForStart()) return;
      observer = new MutationObserver(() => { waitForStart(); });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true });
      timeoutId = setTimeout(() => {
        cleanup();
        post({ event: 'error', error: 'Не удалось сбросить предыдущую диктовку на странице Claude WebView.' });
      }, 3000);
      return;
    }
    const btn = findStartButton();
    if (!btn) {
      const el = findInput();
      const labels = visibleButtonsIn(findComposerRoot()).map(buttonLabel).filter(Boolean);
      post({ event: 'debug', message: `start: mic button not found; composer buttons=${JSON.stringify(labels)}` });
      post({ event: 'error', error: el ? 'Не найдена кнопка голосового ввода на странице Claude WebView.' : 'Не найдено поле ввода на странице Claude WebView. Войдите в аккаунт.' });
      return;
    }
    clickStartAndConfirm(btn);
  }

  function handleStop() {
    stopLiveObserver();
    const composer = findComposerRoot();
    const labels = visibleButtonsIn(composer).map(buttonLabel).filter(Boolean);
    const btn = findConfirmStopButton();
    post({ event: 'debug', message: `stop: active=${active}, clicked=${btn ? JSON.stringify(buttonLabel(btn)) : 'none'}, composer buttons=${JSON.stringify(labels)}` });

    if (!active && !btn) {
      cleanup();
      const text = readText(findInput());
      post({ event: 'stopped', text });
      return;
    }

    if (btn) btn.click();

    const stoppedAt = Date.now();
    lastStopAt = stoppedAt;
    const waitWs = activeWsOpen && activeWsId > 0;
    const targetWsId = activeWsId;
    let wsDone = false;
    let wsDoneReason = '';
    let lastText = '';

    const finish = (reason) => {
      active = false;
      cleanup();
      const input = findInput();
      const finalText = readText(input);
      post({
        event: 'debug',
        message: `stop +${Date.now() - stoppedAt}ms: finished (${reason}), len=${finalText.length}, preview=${previewText(finalText)}`,
      });
      post({ event: 'stopped', text: finalText });
    };

    const schedule = (ms, reason) => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(() => finish(reason), ms);
    };

    const onChange = () => {
      if (findCancelButton()) return;
      const text = readText(findInput());
      if (text && text !== lastText) {
        lastText = text;
        if (wsDone) {
          schedule(80, wsDoneReason);
        } else if (!waitWs) {
          schedule(800, 'settled-fallback');
        }
      }
    };

    cleanup();
    observer = new MutationObserver(onChange);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    if (waitWs) {
      onStopWsEvent = (d) => {
        if (d.id !== targetWsId) return;
        if (d.kind === 'msg' && d.msgType === 'TranscriptEndpoint') {
          wsDone = true;
          wsDoneReason = 'ws-endpoint';
          schedule(80, wsDoneReason);
        } else if (d.kind === 'close' || d.kind === 'error') {
          wsDone = true;
          wsDoneReason = `ws-${d.kind}`;
          schedule(80, wsDoneReason);
        }
      };
    }

    schedule(8000, 'timeout-8s');
    onChange();
  }

  function handleCancel() {
    active = false;
    cleanup();
    stopLiveObserver();
    const btn = findCancelButton();
    post({ event: 'debug', message: `cancel: clicked=${btn ? JSON.stringify(buttonLabel(btn)) : 'none'}` });
    if (btn) btn.click();
    clearInput(findInput());
  }

  window.__sttPing = () => {
    post({ event: 'ready', url: location.href });
  };

  window.__sttCmd = (cmd) => {
    try {
      if (cmd === 'start') handleStart();
      else if (cmd === 'stop') handleStop();
      else if (cmd === 'cancel') handleCancel();
    } catch (err) {
      console.error('[claude-webview] cmd handler error:', cmd, err);
      post({ event: 'error', error: `Ошибка скрипта: ${err && err.message ? err.message : String(err)}` });
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => post({ event: 'ready', url: location.href }), { once: true });
  } else {
    post({ event: 'ready', url: location.href });
  }
  window.addEventListener('load', () => post({ event: 'ready', url: location.href }), { once: true });
  setInterval(() => post({ event: 'ready', url: location.href }), 5000);
})();
