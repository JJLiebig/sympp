// Change signals queue one catch-up read without invalidating the active read.
// Explicit reads supersede earlier work, so saves, timers and reconnects can
// recover from a stalled fetch and cannot be overwritten by a pre-save response.
export function coalescedRead<T>(load: (signal: AbortSignal) => Promise<T>, show: (value: T) => void, fail: (error: unknown) => void) {
  let active: AbortController | null = null;
  let pending = false;
  const read = async () => {
    pending = false;
    active?.abort();
    const controller = new AbortController();
    active = controller;
    try {
      const value = await load(controller.signal);
      if (active === controller) show(value);
    } catch (error) {
      if (active === controller) fail(error);
    } finally {
      if (active === controller) {
        // A failed read can still have another GET outstanding.
        controller.abort();
        active = null;
        if (pending) void read();
      }
    }
  };
  const changed = () => {
    if (active) pending = true;
    else void read();
  };
  const cancel = () => {
    active?.abort();
    active = null;
    pending = false;
  };
  return { read, changed, cancel };
}
