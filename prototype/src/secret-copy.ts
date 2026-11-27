const COPY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></svg>';
const CHECK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"/></svg>';

export async function copySecretValue(value: string): Promise<boolean> {
  if (!value) return false;
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

export function secretInputRow(input: HTMLInputElement): HTMLDivElement {
  const row = document.createElement('div');
  row.className = 'secret-input-row';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn secondary secret-copy-btn';
  button.innerHTML = COPY_ICON;
  button.title = 'Скопировать токен';
  button.setAttribute('aria-label', 'Скопировать токен');
  let resetTimer: ReturnType<typeof setTimeout> | undefined;
  button.addEventListener('click', () => {
    if (!input.value) return;
    void copySecretValue(input.value).then(copied => {
      if (!copied) return;
      button.innerHTML = CHECK_ICON;
      button.dataset.copied = 'true';
      button.title = 'Скопировано';
      button.setAttribute('aria-label', 'Скопировано');
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        button.innerHTML = COPY_ICON;
        delete button.dataset.copied;
        button.title = 'Скопировать токен';
        button.setAttribute('aria-label', 'Скопировать токен');
      }, 1400);
    });
  });
  row.append(input, button);
  return row;
}
