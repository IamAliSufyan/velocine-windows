import { Check, ChevronDown } from 'lucide-preact';
import type { ComponentChildren } from 'preact';
import { createPortal } from 'preact/compat';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

export type MenuAnchor =
  | { kind: 'element'; el: HTMLElement; align?: 'left' | 'right' }
  | { kind: 'point'; x: number; y: number };

export interface MenuItem {
  id: string;
  label: string;
  icon?: ComponentChildren;
  value?: string;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  keepOpen?: boolean;
  onSelect: () => void;
}

const EDGE = 8;

/** One popover used for dropdowns, right-click menus, and compact tool popovers. */
export function Menu(props: {
  anchor: MenuAnchor | null;
  label: string;
  items?: MenuItem[];
  children?: ComponentChildren;
  width?: number;
  class?: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>({
    left: -9999,
    top: -9999,
    origin: 'top left',
  });

  useLayoutEffect(() => {
    const { anchor } = props;
    const el = ref.current;
    if (!anchor || !el) return;

    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = 0;
    let top = 0;
    let originX = 'left';
    let originY = 'top';

    if (anchor.kind === 'point') {
      left = anchor.x;
      top = anchor.y;
      if (left + rect.width > vw - EDGE) {
        left = Math.max(EDGE, anchor.x - rect.width);
        originX = 'right';
      }
      if (top + rect.height > vh - EDGE) {
        top = Math.max(EDGE, anchor.y - rect.height);
        originY = 'bottom';
      }
    } else {
      const box = anchor.el.getBoundingClientRect();
      const alignRight = anchor.align === 'right';
      left = alignRight ? box.right - rect.width : box.left;
      top = box.bottom + 6;
      originX = alignRight ? 'right' : 'left';
      if (left + rect.width > vw - EDGE) {
        left = Math.max(EDGE, vw - rect.width - EDGE);
        originX = 'right';
      }
      if (left < EDGE) {
        left = EDGE;
        originX = 'left';
      }
      if (top + rect.height > vh - EDGE && box.top - rect.height - 6 >= EDGE) {
        top = box.top - rect.height - 6;
        originY = 'bottom';
      } else if (top + rect.height > vh - EDGE) {
        top = Math.max(EDGE, vh - rect.height - EDGE);
      }
    }

    setPos({ left, top, origin: `${originY} ${originX}` });
  }, [props.anchor, props.items?.length, props.label]);

  useEffect(() => {
    if (!props.anchor) return;
    const el = ref.current;
    if (el && props.items) {
      const first =
        el.querySelector<HTMLButtonElement>('button.menu-item[aria-checked="true"]:not(:disabled)') ??
        el.querySelector<HTMLButtonElement>('button.menu-item:not(:disabled)');
      first?.focus();
    } else if (el) {
      const focusable = el.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)');
      (focusable ?? el).focus();
    }

    const restore = props.anchor.kind === 'element' ? props.anchor.el : null;
    const closeAndRestore = () => {
      props.onClose();
      restore?.focus();
    };

    const onPointer = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (ref.current?.contains(target)) return;
      if (props.anchor?.kind === 'element' && props.anchor.el.contains(target)) return;
      props.onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeAndRestore();
        return;
      }
      if (!props.items || !ref.current) return;
      const buttons = [...ref.current.querySelectorAll<HTMLButtonElement>('button.menu-item:not(:disabled)')];
      if (!buttons.length) return;
      const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        buttons[(idx + 1 + buttons.length) % buttons.length].focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        buttons[(idx - 1 + buttons.length) % buttons.length].focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        buttons[0].focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        buttons[buttons.length - 1].focus();
      } else if (e.key === 'Tab') {
        props.onClose();
      }
    };
    const onWindow = () => props.onClose();

    window.addEventListener('mousedown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onWindow);
    return () => {
      window.removeEventListener('mousedown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onWindow);
    };
  }, [props.anchor, props.label]);

  if (!props.anchor) return null;

  // Outside the page: cards and rows clip whatever is drawn inside them.
  return createPortal(
    <div
      ref={ref}
      class={`menu-popover ${props.class ?? ''}`}
      role={props.items ? 'menu' : 'dialog'}
      aria-label={props.label}
      tabIndex={-1}
      style={{
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        transformOrigin: pos.origin,
        width: props.width ? `${props.width}px` : undefined,
      }}
    >
      {props.items
        ? props.items.map((item) => (
            <div key={item.id}>
              {item.separator && <div class="menu-sep" role="separator" />}
              <button
                type="button"
                role={item.checked !== undefined ? 'menuitemradio' : 'menuitem'}
                aria-checked={item.checked !== undefined ? item.checked : undefined}
                disabled={item.disabled}
                class={`menu-item ${item.danger ? 'danger' : ''}`}
                onClick={() => {
                  if (!item.keepOpen) props.onClose();
                  item.onSelect();
                }}
              >
                {item.icon !== undefined ? (
                  <span class="menu-icon" aria-hidden="true">{item.icon}</span>
                ) : (
                  <span class="menu-check">{item.checked ? <Check size={14} /> : null}</span>
                )}
                <span class="menu-label">{item.label}</span>
                {item.value && <span class="menu-value">{item.value}</span>}
              </button>
            </div>
          ))
        : props.children}
    </div>,
    document.body,
  );
}

export interface DropdownOption<T extends string> {
  value: T;
  label: string;
}

/** A compact toolbar button that shows the active choice and applies selections immediately. */
export function DropdownButton<T extends string>(props: {
  label: string;
  valueLabel: string;
  value: T;
  options: readonly DropdownOption<T>[];
  active?: boolean;
  align?: 'left' | 'right';
  onChange: (value: T) => void;
}) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        class={`chip-button ${props.active ? 'active' : ''}`}
        aria-label={`${props.label}: ${props.valueLabel}`}
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        onClick={() => {
          if (anchor) setAnchor(null);
          else if (btnRef.current) setAnchor({ kind: 'element', el: btnRef.current, align: props.align });
        }}
      >
        <span class="chip-text">{props.valueLabel}</span>
        <ChevronDown size={14} />
      </button>
      <Menu
        anchor={anchor}
        label={props.label}
        onClose={() => setAnchor(null)}
        items={props.options.map((opt) => ({
          id: opt.value,
          label: opt.label,
          checked: opt.value === props.value,
          onSelect: () => props.onChange(opt.value),
        }))}
      />
    </>
  );
}

/** Accessible in-app confirmation modal for destructive actions. */
export function ConfirmDialog(props: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!props.open) return;
    confirmRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        props.onCancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [props.open]);

  if (!props.open) return null;

  return (
    <div
      class="veil confirm-veil"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onCancel();
      }}
    >
      <div class="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-body">
        <h2 id="confirm-title">{props.title}</h2>
        <p id="confirm-body">{props.message}</p>
        <div class="confirm-actions">
          <button type="button" class="button" onClick={props.onCancel}>
            Cancel
          </button>
          <button
            ref={confirmRef}
            type="button"
            class={`button ${props.danger ? 'danger-btn' : 'primary'}`}
            onClick={props.onConfirm}
          >
            {props.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
