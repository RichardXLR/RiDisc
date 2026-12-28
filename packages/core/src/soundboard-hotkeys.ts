// Lightweight soundboard hotkey normalization helpers.
// Kept in a dedicated module outside `soundboard.ts` so the lazy Soundboard proxy can match
// saved hotkeys on the very first keypress without pulling the full Soundboard chunk into boot.

const RESERVED_APP_HOTKEYS = new Set(['Alt+M', 'Alt+D', 'Alt+V', 'Alt+B', 'Escape']);

export function normalizeHotkeyString(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().slice(0, 32);
  if (!cleaned) return '';
  const parts = cleaned
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return '';
  let ctrl = false;
  let alt = false;
  let shift = false;
  let mainKey = '';
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'ctrl' || lower === 'control') ctrl = true;
    else if (lower === 'alt' || lower === 'option') alt = true;
    else if (lower === 'shift') shift = true;
    else {
      // UI-12: Canonicalize key casing (e.g. "a" -> "A", "f1" -> "F1", "numpadadd" -> "NumpadAdd")
      if (/^[a-z0-9]$/i.test(part)) {
        mainKey = part.toUpperCase();
      } else if (/^f(?:1[0-2]|[1-9])$/i.test(part)) {
        mainKey = part.toUpperCase();
      } else if (/^numpad([0-9])$/i.test(part)) {
        mainKey = `Numpad${part.slice(6)}`;
      } else if (/^numpad(add|subtract|multiply|divide|decimal)$/i.test(part)) {
        const suffix = part.slice(6).toLowerCase();
        mainKey = `Numpad${suffix[0]!.toUpperCase()}${suffix.slice(1)}`;
      } else {
        mainKey = part;
      }
    }
  }
  if (!mainKey || !/^(?:[A-Z0-9]|F(?:1[0-2]|[1-9])|Numpad[0-9]|Numpad(?:Add|Subtract|Multiply|Divide|Decimal))$/.test(mainKey)) {
    return '';
  }
  const isFunctionOrNumpad = (mainKey.startsWith('F') && mainKey.length >= 2) || mainKey.startsWith('Numpad');
  if (!ctrl && !alt && !shift && !isFunctionOrNumpad) {
    return '';
  }
  const canonical = [
    ctrl ? 'Ctrl' : '',
    alt ? 'Alt' : '',
    shift ? 'Shift' : '',
    mainKey,
  ]
    .filter(Boolean)
    .join('+');
  if (RESERVED_APP_HOTKEYS.has(canonical)) return '';
  return canonical;
}

export function normalizeHotkeyEvent(e: {
  code?: string;
  key?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}): string {
  if (e.metaKey) return '';
  const code = typeof e.code === 'string' ? e.code : '';
  const key = typeof e.key === 'string' ? e.key : '';
  if (
    code === 'ControlLeft' ||
    code === 'ControlRight' ||
    code === 'AltLeft' ||
    code === 'AltRight' ||
    code === 'ShiftLeft' ||
    code === 'ShiftRight' ||
    code === 'MetaLeft' ||
    code === 'MetaRight'
  ) {
    return '';
  }

  let mainKey = '';
  if (/^Digit([0-9])$/.test(code)) {
    mainKey = code.slice(5);
  } else if (/^Key([A-Z])$/.test(code)) {
    mainKey = code.slice(3);
  } else if (/^F(1[0-2]|[1-9])$/.test(code)) {
    mainKey = code;
  } else if (/^Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal)$/.test(code)) {
    mainKey = code;
  } else if (/^F(1[0-2]|[1-9])$/.test(key)) {
    mainKey = key;
  } else if (/^[a-zA-Z0-9]$/.test(key)) {
    mainKey = key.toUpperCase();
  }
  if (!mainKey) return '';

  const raw = [
    e.ctrlKey ? 'Ctrl' : '',
    e.altKey ? 'Alt' : '',
    e.shiftKey ? 'Shift' : '',
    mainKey,
  ]
    .filter(Boolean)
    .join('+');

  return normalizeHotkeyString(raw);
}

export function formatHotkeyLabel(hotkey: string): string {
  if (!hotkey) return '';
  return hotkey
    .replace('NumpadAdd', 'Num+')
    .replace('NumpadSubtract', 'Num-')
    .replace('NumpadMultiply', 'Num*')
    .replace('NumpadDivide', 'Num/')
    .replace('NumpadDecimal', 'Num.')
    .replace(/^((?:Ctrl\+|Alt\+|Shift\+)*)Numpad([0-9])$/, '$1Num$2');
}
