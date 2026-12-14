// Keep at most one future read. A hidden webview waits for visibility instead
// of accumulating overdue timers. Requests already in flight finish normally.
export function visiblePoll() {
  let timer, pending;
  function cancel() {
    clearTimeout(timer);
    pending = undefined;
  }
  function run() {
    if (document.hidden || !pending) return;
    const callback = pending;
    cancel();
    return callback();
  }
  function schedule(callback, delay = 0) {
    cancel();
    pending = callback;
    if (document.hidden) return;
    if (!delay) return run();
    timer = setTimeout(run, delay);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else run();
  });
  return { schedule, cancel };
}

export function retryDelay(failures) {
  return Math.min(30_000, 2500 * 2 ** (failures - 1));
}
