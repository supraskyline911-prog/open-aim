// Unadjusted pointer lock supplies the counts. Raw updates only change when
// Chromium delivers them; never combine raw updates with mousemove counts.
export function attachPointerInput(target, consume, { rawPointer = true } = {}) {
  const doc = target.ownerDocument;
  const view = doc.defaultView;
  const raw = rawPointer && view.isSecureContext && 'onpointerrawupdate' in view;
  const eventName = raw ? 'pointerrawupdate' : 'mousemove';
  function move(event) {
    if (doc.pointerLockElement !== target || !doc.hasFocus()) return;
    if (raw && event.pointerType !== 'mouse') return;
    if (!Number.isFinite(event.movementX) || !Number.isFinite(event.movementY)) return;
    // The dispatched delta already includes coalesced samples. Adding those
    // again would multiply sensitivity, especially with high polling rates.
    consume(event);
  }
  doc.addEventListener(eventName, move, { passive: true });
  return () => doc.removeEventListener(eventName, move);
}

export function attachRawInput(target, consume) {
  const doc = target.ownerDocument;
  const rawMouse = globalThis.__aimDesktop?.rawMouse;
  if (!rawMouse?.available) return null;
  return rawMouse.onDelta((dx, dy, tEpochMs) => {
    if (doc.pointerLockElement !== target) return;
    consume({ movementX: dx, movementY: dy, pointerType: 'mouse', timeStamp: Number.isFinite(tEpochMs) ? tEpochMs : performance.timeOrigin + performance.now(), isTrusted: true });
  });
}
