/** Reports whether focus moved away from `trigger` to another element since the call. */
export function watchFocus(trigger: Element | null): { mayFocus: () => boolean; stop: () => void } {
  let moved = false;
  const changed = (event: FocusEvent) => { if (event.target !== trigger && event.target !== document.body) moved = true; };
  document.addEventListener('focusin', changed);
  return { mayFocus: () => !moved, stop: () => document.removeEventListener('focusin', changed) };
}
