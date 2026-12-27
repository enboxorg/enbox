/**
 * Focuses a control on the next microtask and retries across the next
 * animation frame and a short timeout for dialogs and web components still opening.
 */
export function focusFieldSoon(field: HTMLElement | null | undefined): void {
  if (!(field instanceof HTMLElement)) {
    return;
  }

  const tryFocus = (): void => {
    const control = field as HTMLElement & { setFocus?: () => Promise<void> | void };
    if (typeof control.setFocus === 'function') {
      void control.setFocus();
      return;
    }

    field.focus();
  };

  queueMicrotask(() => {
    tryFocus();
    window.requestAnimationFrame(tryFocus);
    window.setTimeout(tryFocus, 100);
  });
}
