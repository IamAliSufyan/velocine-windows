import { X } from 'lucide-preact';
import { useEffect, useState } from 'preact/hooks';

interface ToastItem {
  id: number;
  text: string;
  undo?: () => void;
}

type Listener = (item: ToastItem | null) => void;

const listeners = new Set<Listener>();
let nextId = 1;
let currentToast: ToastItem | null = null;
let hideTimer = 0;

function publish(item: ToastItem | null) {
  currentToast = item;
  for (const fn of listeners) fn(item);
}

/** Shows one brief notification at the bottom of the window, with an optional Undo action. */
export function toast(text: string, undo?: () => void): void {
  clearTimeout(hideTimer);
  const item: ToastItem = { id: nextId++, text, undo };
  publish(item);
  hideTimer = window.setTimeout(() => {
    if (currentToast?.id === item.id) publish(null);
  }, undo ? 6000 : 4200);
}

export function dismissToast(): void {
  clearTimeout(hideTimer);
  publish(null);
}

export function ToastHost() {
  const [item, setItem] = useState<ToastItem | null>(currentToast);

  useEffect(() => {
    listeners.add(setItem);
    return () => {
      listeners.delete(setItem);
    };
  }, []);

  if (!item) return null;

  return (
    <div class="toast-host" role="status" aria-live="polite">
      <div class="toast" key={item.id}>
        <span class="toast-text">{item.text}</span>
        {item.undo && (
          <button
            type="button"
            class="toast-undo"
            onClick={() => {
              const fn = item.undo;
              dismissToast();
              fn?.();
            }}
          >
            Undo
          </button>
        )}
        <button type="button" class="toast-close" aria-label="Dismiss notification" onClick={dismissToast}>
          <X size={14} />
        </button>
      </div>
    </div>
  );
}
