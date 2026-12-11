import { useEffect, useRef } from 'react';

const overlays = [];
let restorePage;

function lockPage() {
  const { body, documentElement } = document;
  const x = window.scrollX;
  const y = window.scrollY;
  const scrollbar = window.innerWidth - documentElement.clientWidth;
  const properties = {
    position: 'fixed',
    top: `${-y}px`,
    left: `${-x}px`,
    width: `calc(100% - ${scrollbar}px)`,
    overflow: 'hidden'
  };
  const saved = Object.keys(properties).map(name => [
    name, body.style.getPropertyValue(name), body.style.getPropertyPriority(name)
  ]);
  for (const [name, value] of Object.entries(properties)) body.style.setProperty(name, value);
  return () => {
    for (const [name, value, priority] of saved) body.style.setProperty(name, value, priority);
    window.scrollTo({ left: x, top: y, behavior: 'instant' });
  };
}

const focusSelector = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]';

function focusable(panel) {
  return [...panel.querySelectorAll(focusSelector)].filter(node =>
    node.tabIndex >= 0 && !node.matches(':disabled') && !node.closest('[inert], [aria-hidden="true"]')
    && node.getClientRects().length && getComputedStyle(node).visibility === 'visible'
  );
}

export default function usePortalOverlay(open, panelRef, onClose, returnFocusRef) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open || !panelRef.current) return undefined;
    const panel = panelRef.current;
    const previous = returnFocusRef?.current || document.activeElement;
    if (!overlays.length) restorePage = lockPage();
    overlays.push(panel);

    const moveFocus = node => node?.focus({ preventScroll: true });
    const frame = requestAnimationFrame(() => {
      if (overlays.at(-1) === panel) moveFocus(focusable(panel)[0] || panel);
    });

    const onKeyDown = event => {
      if (overlays.at(-1) !== panel || event.defaultPrevented) return;
      if (event.key === 'Escape' && closeRef.current) {
        event.preventDefault();
        closeRef.current();
      }
      if (event.key !== 'Tab') return;
      const controls = focusable(panel);
      const edge = event.shiftKey ? controls.at(-1) : controls[0];
      const opposite = event.shiftKey ? controls[0] : controls.at(-1);
      if (!controls.includes(document.activeElement) || document.activeElement === opposite) {
        event.preventDefault();
        moveFocus(edge || panel);
      }
    };
    document.addEventListener('keydown', onKeyDown);

    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown);
      const wasTop = overlays.at(-1) === panel;
      overlays.splice(overlays.indexOf(panel), 1);
      if (!overlays.length) {
        restorePage?.();
        restorePage = undefined;
      }
      if (wasTop && previous?.isConnected && (!overlays.length || overlays.at(-1).contains(previous))) {
        moveFocus(previous);
      }
    };
  }, [open, panelRef, returnFocusRef]);
}
