import type { ConversationControl } from "../domain/execution.js";

// Human waits suspend the active-time budget. Cancellation still reaches the same signal.
export function executionTimeout(seconds: number, cancellation: AbortSignal) {
  const controller = new AbortController();
  const signal = AbortSignal.any([cancellation, controller.signal]);
  let remaining = seconds * 1000;
  let started = performance.now();
  let paused = 0;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout>;
  const expire = () =>
    controller.abort(
      new DOMException("The session reached the time limit.", "TimeoutError"),
    );
  const start = () => {
    started = performance.now();
    timer = setTimeout(expire, remaining);
  };
  const control: ConversationControl = {
    pauseTimeout: () => {
      signal.throwIfAborted();
      if (!paused) {
        remaining -= performance.now() - started;
        clearTimeout(timer);
        if (remaining <= 0) {
          expire();
          signal.throwIfAborted();
        }
      }
      paused++;
      let resumed = false;
      return () => {
        if (resumed) return;
        resumed = true;
        paused--;
        if (!paused && !disposed && !signal.aborted) start();
      };
    },
  };
  start();
  return {
    signal,
    control,
    dispose: () => {
      disposed = true;
      clearTimeout(timer);
    },
  };
}
