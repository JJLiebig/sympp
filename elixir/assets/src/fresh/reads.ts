import { coalescedRead } from "../coalesced-read";
import { api } from "./api";
import type { Archived, Board, Hydrated } from "./model";
import { movingGoals, settle } from "./pending";

// What a route last answered, with its ETag. The board asks with that ETag, and HTTP 304 hands back this same
// object, so a read that changed nothing is told apart by identity.
export type Tagged<T> = { body: T; etag: string | null };
export type Fetched = { hydrated: Tagged<Hydrated>; archived: Tagged<Archived> | null; state: "settled" | "pending" | "incomplete" };
type SurfaceRead<T> = { snapshot: Tagged<T> | null; pending: boolean };

async function conditional<T>(url: string, shown: Tagged<T> | null, signal: AbortSignal): Promise<SurfaceRead<T>> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (shown?.etag) headers["if-none-match"] = shown.etag;
  // Bound silence, not transfer time. A large snapshot can take minutes over a slow link.
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const progress = () => {
    clearTimeout(timer);
    timer = setTimeout(() => deadline.abort(), 30_000);
  };
  progress();
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.any([signal, deadline.signal]) });
    const pending = response.headers.get("x-sympp-board-refresh") === "pending";
    if (response.status === 202) return { snapshot: shown, pending: true };
    if (response.status === 304 && shown) return { snapshot: shown, pending };
    if (!response.ok || !response.body) throw new Error(`Could not read the ledger (${response.status})`);
    progress();
    const bytes = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        progress();
        controller.enqueue(chunk);
      },
    }));
    const body = await new Response(bytes).json() as T;
    return { snapshot: { body, etag: response.headers.get("etag") }, pending };
  } finally {
    clearTimeout(timer!);
  }
}

function readState(live: SurfaceRead<Hydrated>, archive: SurfaceRead<Archived> | null): Fetched["state"] {
  if (!archive) return "incomplete";
  return live.pending || archive.pending ? "pending" : "settled";
}

function sameSnapshots(before: Fetched | null | undefined, after: Fetched) {
  return before && after.hydrated === before.hydrated && after.archived === before.archived;
}

// Give normally paired responses a chance to paint together. This never cancels a slow archive.
async function waitForArchive(request: Promise<SurfaceRead<Archived> | null>, preview: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const grace = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 250); });
    const early = await Promise.race([request, grace]);
    if (early !== undefined) return early;
    preview();
    return request;
  } finally {
    clearTimeout(timer);
  }
}

// Reads the board against what it shows. Null when nothing changed. `shown` must be what the board shows, never a
// read it threw away: that read's ETag would make the next one answer 304 for a board the operator never saw.
export async function readBoard(shown: Fetched | null, signal: AbortSignal, preview: (partial: Fetched) => void): Promise<Fetched | null> {
  const previousArchive = shown?.archived ?? null;
  const current = conditional<Hydrated>(api("/dashboard/hydrated"), shown?.hydrated ?? null, signal);
  const request = conditional<Archived>(api("/dashboard?surface=archived"), previousArchive, signal).catch(() => null);
  const live = await current;
  const { snapshot: hydrated } = live;
  // A 202 without a first live snapshot must release the queue for the ready signal.
  if (!hydrated) return null;
  // Once visible, keep the pair together. A goal moving to the shelf can be absent from both halves mid-read.
  const archive = shown ? await request : await waitForArchive(request, () => {
    if (!signal.aborted) preview({ hydrated, archived: null, state: "pending" });
  });
  const archived = archive?.snapshot ?? previousArchive;
  const next = { hydrated, archived, state: readState(live, archive) };
  return shown?.state === next.state && sameSnapshots(shown, next) ? null : next;
}

// A board read, and the routes it was read from, which the next read asks with.
export type Read<L extends { board: Board }> = { loaded: L; fetched: Fetched | null };

function withMoves<L extends { board: Board }>(fresh: Read<L>, previous: Read<L> | null): Read<L> {
  if (!previous || !fresh.fetched) return fresh;
  const moving = movingGoals(previous.loaded.board, fresh.loaded.board);
  if (!moving.length) return fresh;
  return { ...fresh, loaded: { ...fresh.loaded, board: { ...fresh.loaded.board, moving } } };
}

// The board's reads, each against what it shows: `show` gets each read, or null when nothing changed. A settled
// snapshot can confirm an action even on a 304 if the stream saw the outcome before the action returned.
export function boardReads<L extends { board: Board }>(load: (shown: Fetched | null, signal: AbortSignal, preview: (partial: Read<L>) => void) => Promise<Read<L> | null>, show: (fresh: Read<L> | null) => void, fail: (error: unknown) => void) {
  let shown: Read<L> | null = null;
  // A lost response can leave an otherwise healthy event stream silent for the full five-minute fallback.
  // A change, save or reconnect takes the place of a scheduled retry.
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let builds = 0;
  const recover = () => {
    // A stream event can replace this timer. Only charge attempts that actually run.
    const delay = [1000, 5000][failures];
    if (delay) retry = setTimeout(() => {
      failures++;
      reads.changed();
    }, delay);
  };
  const afterRead = () => {
    if (shown?.fetched?.state === "incomplete") return recover();
    failures = 0;
    // Either first snapshot can return 202 with Retry-After 1. Only spend a retry when the stream stays quiet.
    if (!shown || (shown.fetched && !shown.fetched.archived)) {
      const delay = [1000, 5000, 15000, 30000][builds];
      if (delay) retry = setTimeout(() => {
        builds++;
        reads.changed();
      }, delay);
      return;
    }
    builds = 0;
  };
  const reads = coalescedRead((signal) => {
    clearTimeout(retry);
    return load(shown?.fetched ?? null, signal, (partial) => {
      shown = partial;
      show(partial);
    });
  }, (fresh: Read<L> | null) => {
    const before = shown?.fetched;
    if (fresh) shown = withMoves(fresh, shown);
    afterRead();
    if (shown && (!shown.fetched || shown.fetched.state === "settled")) settle(shown.loaded.board);
    // Recovery alone must not reset the board clock to the cached snapshot's generation time.
    const same = fresh?.fetched && sameSnapshots(before, fresh.fetched);
    show(!fresh || same ? null : shown);
  }, (error) => {
    recover();
    fail(error);
  });
  return { ...reads, cancel: () => {
    clearTimeout(retry);
    reads.cancel();
  } };
}

// After a dropped stream, wait longer each time it fails again.
const RETRY_MS = [1e3, 2e3, 5e3, 10e3, 30e3];

// The backend says when the board changed; the board then reads again. The stream reconnects after it drops, and
// every connect reads, because changes missed meanwhile are not replayed. The first connect queues behind the
// board's first read, so a change made before the stream was listening is still read.
export function listen(url: string, { read, changed }: { read: () => void; changed: () => void }) {
  let stream: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let connected = false;
  const connect = () => {
    const current = new EventSource(url);
    stream = current;
    current.addEventListener("open", () => {
      failures = 0;
      // A reconnect also gets past a read that stalled with the connection.
      if (connected) read();
      else changed();
      connected = true;
    });
    current.addEventListener("dashboard_changed", changed);
    current.addEventListener("error", () => {
      if (stream !== current) return;
      current.close();
      stream = null;
      timer = setTimeout(connect, RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
    });
  };
  connect();
  return () => {
    clearTimeout(timer);
    stream?.close();
    stream = null;
  };
}
