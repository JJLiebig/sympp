import { coalescedRead } from "../coalesced-read";
import { afterEach, expect, it, vi } from "vitest";

import { applyDemo, demoLedger, type DemoLedger } from "./mock";
import { buildBoard, openAt, type Board } from "./model";
import type { OperatorAction } from "./operator";
import { operate, project, pendingActions } from "./pending";
import { boardReads, listen, readBoard, type Fetched, type Read } from "./reads";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

it("publishes answered asks despite continuous invalidations and catches up after a failed read", async () => {
  const first = deferred<string[]>();
  const answered = deferred<string[]>();
  const failed = deferred<string[]>();
  const recovered = deferred<string[]>();
  const load = vi.fn()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(answered.promise)
    .mockReturnValueOnce(failed.promise)
    .mockReturnValueOnce(recovered.promise);
  const show = vi.fn();
  const fail = vi.fn();
  const { read, changed } = coalescedRead(load, show, fail);
  void read();
  // More changes than the dashboard can read: they must not discard its results
  // or start concurrent reads. The next read contains the committed answer.
  for (let i = 0; i < 20; i++) changed();
  expect(load).toHaveBeenCalledTimes(1);
  first.resolve(["open-ask"]);
  await first.promise;
  expect(show).toHaveBeenLastCalledWith(["open-ask"]);
  expect(load).toHaveBeenCalledTimes(2);
  changed();
  answered.resolve([]);
  await answered.promise;
  expect(show).toHaveBeenLastCalledWith([]);
  expect(load).toHaveBeenCalledTimes(3);
  changed();
  const offline = new Error("offline");
  failed.reject(offline);
  await failed.promise.catch(() => undefined);
  expect(fail).toHaveBeenCalledWith(offline);
  recovered.resolve([]);
  await recovered.promise;
  expect(show).toHaveBeenCalledTimes(3);
  expect(load).toHaveBeenCalledTimes(4);
  // A later timer or reconnect can start another read after the queue drains.
  load.mockResolvedValueOnce(["new-ask"]);
  await read();
  expect(show).toHaveBeenLastCalledWith(["new-ask"]);
});

it("explicit refreshes recover from stalled reads and reject pre-save data and errors", async () => {
  const stalled = deferred<string>();
  const preSave = deferred<string>();
  const load = vi.fn().mockReturnValueOnce(stalled.promise).mockReturnValueOnce(preSave.promise).mockResolvedValue("saved");
  const show = vi.fn();
  const fail = vi.fn();
  const { read, changed } = coalescedRead(load, show, fail);
  const initial = read();
  changed();
  const beforeSave = read();
  changed();
  // The successful save starts its own read despite both earlier fetches hanging.
  await read();
  expect(show).toHaveBeenLastCalledWith("saved");
  preSave.resolve("old settings");
  await beforeSave;
  stalled.reject(new Error("old connection"));
  await initial;
  expect(show).toHaveBeenCalledExactlyOnceWith("saved");
  expect(fail).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledTimes(3);
});

// The factory as the board reads it: each route answers with its ETag, and 304 when asked with the current one.
// `hold` keeps the next hydrated read waiting until the test lets it answer.
function factory(start: DemoLedger) {
  let ledger = start;
  let version = 1;
  let building: "live" | "archive" | null = null;
  let refreshing = false;
  let hold: Promise<void> | null = null;
  const asked: Array<string | null> = [];
  const etag = () => `"v${version}"`;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const tag = (init?.headers as Record<string, string> | undefined)?.["if-none-match"] ?? null;
    const archivedRoute = url.includes("archived");
    if (!archivedRoute) asked.push(tag);
    if (building === (archivedRoute ? "archive" : "live")) return new Response(JSON.stringify({ status: "building" }), { status: 202, headers: { "retry-after": "1" } });
    // What the read answers is fixed when it reaches the factory, however long it then takes to arrive.
    const [body, current] = [archivedRoute ? ledger.archived : ledger.hydrated, etag()];
    if (!archivedRoute && hold) await hold;
    const headers: Record<string, string> = { etag: current };
    if (refreshing && archivedRoute) headers["x-sympp-board-refresh"] = "pending";
    if (tag === current) return new Response(null, { status: 304, headers });
    return new Response(JSON.stringify(body), { status: 200, headers });
  });
  vi.stubGlobal("fetch", fetch);
  return {
    asked,
    fetch,
    change(next: DemoLedger) {
      ledger = next;
      version += 1;
    },
    building(pending: "live" | "archive" | null) {
      building = pending;
    },
    refreshing(pending: boolean) {
      refreshing = pending;
    },
    get ledger() {
      return ledger;
    },
    holdNext() {
      let release!: () => void;
      hold = new Promise<void>((yes) => { release = yes; });
      return () => {
        hold = null;
        release();
      };
    },
  };
}

class FakeStream {
  static opened: FakeStream[] = [];
  closed = false;
  private listeners = new Map<string, Array<() => void>>();
  constructor(readonly url: string) {
    FakeStream.opened.push(this);
  }
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closed = true;
  }
  emit(type: string) {
    if (!this.closed) this.listeners.get(type)?.forEach((listener) => listener());
  }
}

// The board's read path, as App wires it: change signals and reconnects read against what is shown.
async function load(shown: Fetched | null, signal: AbortSignal, preview: (partial: Read<{ board: Board }>) => void) {
  const prepare = (fetched: Fetched) => ({ loaded: { board: buildBoard(fetched.hydrated.body, {}, fetched.archived?.body).board }, fetched });
  const fetched = await readBoard(shown, signal, (partial) => preview(prepare(partial)));
  return fetched && prepare(fetched);
}

function liveBoard(fail: (error: unknown) => void = (error) => { throw error; }) {
  let shown: Board | null = null;
  const show = vi.fn((fresh: Read<{ board: Board }> | null) => {
    if (fresh) shown = fresh.loaded.board;
  });
  const { read, changed, cancel } = boardReads(load, show, fail);
  FakeStream.opened = [];
  vi.stubGlobal("EventSource", FakeStream);
  const disconnect = listen("/events", { read, changed });
  const stop = () => { disconnect(); cancel(); };
  const openAsks = () => (shown ? project(shown, pendingActions()).asks.filter((ask) => openAt(ask, Infinity)).map((ask) => ask.id) : []);
  return { read, show, stop, openAsks, visible: () => project(shown!, pendingActions()), stream: () => FakeStream.opened.at(-1)! };
}

const NOW = Date.parse("2026-11-10T12:00:00Z");

function holdArchive(server: ReturnType<typeof factory>) {
  const archive = deferred<Response>();
  server.fetch.mockImplementationOnce(server.fetch.getMockImplementation()!).mockReturnValueOnce(archive.promise);
  return () => archive.resolve(new Response(JSON.stringify(server.ledger.archived), { headers: { etag: '"late"' } }));
}

it("lets a ready event through when a first 202 is paired with a stalled archive", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  server.building("live");
  const release = holdArchive(server);
  void board.read();
  server.building(null);
  board.stream().emit("dashboard_changed");
  await vi.advanceTimersByTimeAsync(1000);
  expect(board.openAsks()).toContain("ask-slack");
  expect(server.asked).toEqual([null, null]);
  release();
  board.stop();
});

it("shows live data while the first archive is stalled, then adds it without another GET", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  const release = holdArchive(server);
  const reading = board.read();
  await vi.advanceTimersByTimeAsync(1000);
  expect(board.openAsks()).toContain("ask-slack");
  const first = board.show.mock.lastCall![0]!.fetched!;
  expect(first.archived).toBeNull();
  expect(first.state).toBe("pending");
  await vi.advanceTimersByTimeAsync(10_000);
  release();
  await reading;
  expect(server.fetch).toHaveBeenCalledTimes(2);
  expect(board.show.mock.lastCall![0]!.fetched!.hydrated).toBe(first.hydrated);
  expect(board.show.mock.lastCall![0]!.fetched!.archived?.body).toEqual(server.ledger.archived);
  board.stop();
});

it("retains the old shelf and saved action until a newer read supersedes a slow archive", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  await board.read();
  expect(board.show).toHaveBeenCalledTimes(1);
  const first = board.show.mock.lastCall![0]!.fetched!;
  const action: OperatorAction = { kind: "goal", goalId: "wr-qr", step: "archive" };
  await operate(action, async () => server.change(applyDemo(server.ledger, action, NOW)), () => {});
  const release = holdArchive(server);
  const stalled = board.read();
  await vi.advanceTimersByTimeAsync(1000);
  expect(board.show.mock.lastCall![0]!.fetched!.archived).toBe(first.archived);
  expect(pendingActions()).toContainEqual(action);
  const visible = project(board.show.mock.lastCall![0]!.loaded.board, pendingActions());
  expect(visible.goals.find((goal) => goal.id === "wr-qr")?.phase).toBe("archived");

  await board.read();
  expect(server.asked).toEqual([null, '"v1"', '"v1"']);
  expect(server.fetch.mock.lastCall![1]?.headers).toMatchObject({ "if-none-match": '"v1"' });
  expect(pendingActions()).not.toContainEqual(action);
  release();
  await stalled;
  expect(board.show.mock.lastCall![0]!.fetched!.archived?.etag).toBe('"v2"');
  board.stop();
});

it("keeps a goal on the shelf after Archive when only the live response arrives", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  await board.read();
  const move: OperatorAction = { kind: "archive", goalIds: ["wr-qr", "wr-recap"] };
  const written = deferred<void>();
  const saving = operate(move, async () => {
    const moved = applyDemo(server.ledger, move, NOW);
    server.change(applyDemo(moved, { kind: "answer", askId: "ask-slack", answer: { text: "Added." } }, NOW));
    await written.promise;
  }, () => {});
  // One GET reached the server before the move, the other afterwards. Neither reports pending.
  const respond = server.fetch.getMockImplementation()!;
  server.fetch.mockImplementationOnce(respond).mockResolvedValueOnce(new Response(null, { status: 304 }));
  await board.read();
  const split = project(board.show.mock.lastCall![0]!.loaded.board, pendingActions());
  written.resolve();
  await saving;
  server.fetch.mockImplementationOnce(server.fetch.getMockImplementation()!).mockRejectedValueOnce(new TypeError("offline"));
  await board.read();
  const shown = board.visible;
  const shelf = () => shown().goals.filter((goal) => goal.phase === "archived").map((goal) => goal.id);
  const during = shelf();
  expect(board.openAsks()).not.toContain("ask-slack");
  expect(pendingActions()).toContainEqual(move);
  await vi.advanceTimersByTimeAsync(1000);
  expect(pendingActions()).not.toContainEqual(move);
  expect(shelf().sort()).toEqual(["wr-qr", "wr-recap", "wr-vod"]);
  expect(split.goals.filter((goal) => goal.phase === "archived").map((goal) => goal.id).sort()).toEqual(shelf().sort());
  expect(during.sort()).toEqual(shelf().sort());
  board.stop();
});

it("replays Complete before Archive so an immediate Restore returns the goal to Done", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  await board.read();
  const step = (step: "complete" | "archive" | "restore") => operate(
    { kind: "goal", goalId: "wr-recap", step },
    async (action) => server.change(applyDemo(server.ledger, action, NOW)),
    () => {},
  );
  await Promise.all([step("complete"), step("archive")]);
  server.fetch.mockImplementationOnce(server.fetch.getMockImplementation()!).mockRejectedValueOnce(new TypeError("offline"));
  await board.read();
  await step("restore");
  const projected = project(board.show.mock.lastCall![0]!.loaded.board, pendingActions());
  await board.read();
  expect(projected.goals.find((goal) => goal.id === "wr-recap")?.phase).toBe("done");
  board.stop();
});

it("keeps Restore visible while the live route still serves its previous snapshot", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  await board.read();
  const restore: OperatorAction = { kind: "goal", goalId: "wr-vod", step: "restore" };
  await operate(restore, async () => server.change(applyDemo(server.ledger, restore, NOW)), () => {});
  server.fetch.mockResolvedValueOnce(new Response(null, { status: 304, headers: { "x-sympp-board-refresh": "pending" } }));
  await board.read();
  const partial = board.show.mock.lastCall![0]!.loaded.board;
  const projected = project(partial, pendingActions());
  expect(pendingActions()).toContainEqual(restore);
  await board.read();
  expect(pendingActions()).not.toContainEqual(restore);
  expect(projected.goals.find((goal) => goal.id === "wr-vod")?.phase).toBe("done");
  board.stop();
});

it("keeps the shelf and an agreed action through a dropped archive response until conditional recovery", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  await board.read();
  const archive = board.show.mock.lastCall![0]!.fetched!.archived;
  const ack: OperatorAction = { kind: "ack", decisionId: "dec-alerts-scope" };
  const send = vi.fn(async () => server.change(applyDemo(server.ledger, ack, NOW)));
  await operate(ack, send, () => {});
  const respond = server.fetch.getMockImplementation()!;
  server.fetch.mockImplementationOnce(respond).mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await board.read();
  const partial = board.show.mock.lastCall![0]!.fetched!;
  expect(partial.archived).toBe(archive);
  expect(partial.hydrated.etag).toBe('"v2"');
  expect(pendingActions()).toContainEqual(ack);

  await vi.advanceTimersByTimeAsync(1000);
  expect(server.fetch.mock.lastCall![1]?.headers).toMatchObject({ "if-none-match": '"v1"' });
  expect(board.show.mock.lastCall![0]!.fetched!.hydrated).toBe(partial.hydrated);
  expect(board.show.mock.lastCall![0]!.fetched!.archived?.etag).toBe('"v2"');
  expect(pendingActions()).not.toContainEqual(ack);
  expect(send).toHaveBeenCalledTimes(1);
  board.stop();
});

it("keeps the running clock when the archive drops and both routes recover unchanged", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  await board.read();
  await vi.advanceTimersByTimeAsync(3600_000);
  server.fetch.mockImplementationOnce(server.fetch.getMockImplementation()!).mockRejectedValueOnce(new TypeError("offline"));
  await board.read();
  await vi.advanceTimersByTimeAsync(1000);
  // App resets the clock to generated_at for every non-null publication.
  expect(board.show.mock.calls.slice(1)).toEqual([[null], [null]]);
  board.stop();
});

function slowResponse(signal: AbortSignal) {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
      signal.addEventListener("abort", () => controller.error(signal.reason));
    },
  }));
  return { response, stream };
}

it("lets a large body continue downloading while bytes keep arriving", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  let body!: ReturnType<typeof slowResponse>;
  server.fetch.mockImplementationOnce(async (_url, init) => {
    body = slowResponse(init!.signal!);
    return body.response;
  });
  const downloading = board.read();
  const bytes = new TextEncoder().encode(JSON.stringify(server.ledger.hydrated));
  for (const chunk of [bytes.slice(0, 100), bytes.slice(100, 200), bytes.slice(200)]) {
    await vi.advanceTimersByTimeAsync(20_000);
    body.stream.enqueue(chunk);
  }
  body.stream.close();
  await downloading;
  expect(board.openAsks()).toContain("ask-slack");
  board.stop();
});

it.each(["headers", "body"])("a change queued behind stalled %s catches up on timeout without an extra retry", async (stage) => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const failed = vi.fn();
  const board = liveBoard(failed);
  await board.read();
  server.fetch.mockImplementationOnce(async (_url, init) => {
    const signal = init!.signal!;
    if (stage === "body") return slowResponse(signal).response;
    return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  const stalled = board.read();
  server.change(applyDemo(server.ledger, { kind: "answer", askId: "ask-slack", answer: { text: "Added." } }, NOW));
  board.stream().emit("dashboard_changed");
  await vi.advanceTimersByTimeAsync(60_000);
  await stalled;
  expect(failed).toHaveBeenCalledTimes(1);
  expect(board.openAsks()).not.toContain("ask-slack");
  expect(server.fetch).toHaveBeenCalledTimes(6);
  board.stop();
});

it("keeps both delayed archive attempts after several quick change signals during an outage", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  await board.read();
  server.change(server.ledger);
  const respond = server.fetch.getMockImplementation()!;
  server.fetch.mockImplementation(async (url, init) => {
    if (url.includes("archived")) throw new TypeError("offline");
    return respond(url, init);
  });
  await board.read();
  for (let i = 0; i < 2; i++) {
    board.stream().emit("dashboard_changed");
    await vi.advanceTimersByTimeAsync(50);
  }
  await vi.advanceTimersByTimeAsync(3200);
  server.fetch.mockImplementation(respond);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(board.show.mock.lastCall![0]?.fetched?.archived?.etag).toBe('"v2"');
  expect(server.asked).toHaveLength(6);
  board.stop();
});

it("bounds retries during an outage, recovers on a signal and stops retrying after teardown", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const respond = server.fetch.getMockImplementation()!;
  const failed = vi.fn();
  const board = liveBoard(failed);
  server.fetch.mockRejectedValue(new TypeError("offline"));
  await board.read();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(failed).toHaveBeenCalledTimes(3);
  server.fetch.mockImplementation(respond);
  board.stream().emit("dashboard_changed");
  await vi.advanceTimersByTimeAsync(0);
  expect(board.openAsks()).toContain("ask-slack");
  server.fetch.mockRejectedValue(new TypeError("offline"));
  await board.read();
  board.stop();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(failed).toHaveBeenCalledTimes(4);
});

it("recovers a lost ready response after reconnecting to a board still building", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const respond = server.fetch.getMockImplementation()!;
  const board = liveBoard(vi.fn());
  server.fetch.mockRejectedValue(new TypeError("offline"));
  await board.read();
  await vi.advanceTimersByTimeAsync(10_000);

  server.fetch.mockImplementation(respond);
  server.building("live");
  board.stream().emit("open");
  await vi.advanceTimersByTimeAsync(0);
  server.building(null);
  server.fetch.mockRejectedValueOnce(new TypeError("lost ready read"));
  board.stream().emit("dashboard_changed");
  await vi.advanceTimersByTimeAsync(1000);
  expect(board.openAsks()).toContain("ask-slack");
  board.stop();
});

it("retries a first snapshot still building when the stream goes quiet", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  server.building("live");
  await board.read();
  expect(board.show).toHaveBeenCalledExactlyOnceWith(null);
  await vi.advanceTimersByTimeAsync(999);
  expect(server.asked).toEqual([null]);

  // A large snapshot can take longer than the first two attempts.
  await vi.advanceTimersByTimeAsync(12_000);
  server.building(null);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(board.openAsks()).toContain("ask-slack");
  expect(server.asked).toEqual([null, null, null, null]);
  board.stop();
});

it("fills a late first archive while keeping the live board visible", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  server.building("archive");
  await board.read();
  expect(board.openAsks()).toContain("ask-slack");
  expect(board.show.mock.lastCall![0]!.fetched!.archived).toBeNull();

  server.building(null);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(server.asked).toEqual([null, '"v1"']);
  expect(board.show.mock.lastCall![0]!.fetched!.archived?.body).toEqual(server.ledger.archived);
  board.stop();
});

it("takes a ready signal immediately instead of retrying a completed first build", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  server.building("live");
  await board.read();
  server.building(null);
  board.stream().emit("dashboard_changed");
  await vi.advanceTimersByTimeAsync(0);
  expect(board.openAsks()).toContain("ask-slack");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(server.asked).toEqual([null, null]);
  board.stop();
});

it("stops checking a stuck first build but still responds to a later change", async () => {
  vi.useFakeTimers();
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  server.building("live");
  await board.read();
  await vi.advanceTimersByTimeAsync(240_000);
  expect(server.asked).toHaveLength(5);
  server.building(null);
  board.stream().emit("dashboard_changed");
  await vi.advanceTimersByTimeAsync(0);
  expect(board.openAsks()).toContain("ask-slack");
  board.stop();
});

it("a change signal reads again with the shown ETag: 304 changes nothing, another client's change appears", async () => {
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  board.stream().emit("open");
  await vi.waitFor(() => expect(board.show).toHaveBeenCalledTimes(1));
  expect(board.openAsks()).toContain("ask-slack");

  board.stream().emit("dashboard_changed");
  await vi.waitFor(() => expect(board.show).toHaveBeenCalledTimes(2));
  expect(server.asked).toEqual([null, '"v1"']);
  expect(board.show).toHaveBeenLastCalledWith(null);

  // Someone else answers the question; only the signal tells this board.
  server.change(applyDemo(server.ledger, { kind: "answer", askId: "ask-slack", answer: { text: "Added." } }, NOW));
  board.stream().emit("dashboard_changed");
  await vi.waitFor(() => expect(board.show).toHaveBeenCalledTimes(3));
  expect(board.openAsks()).not.toContain("ask-slack");
  board.stop();
});

it("a dropped stream reconnects later each time, and reads on every connect", async () => {
  vi.useFakeTimers();
  factory(demoLedger(NOW));
  const board = liveBoard();
  board.stream().emit("open");
  await vi.waitFor(() => expect(board.show).toHaveBeenCalledTimes(1));

  board.stream().emit("error");
  board.stream().emit("error");
  expect(FakeStream.opened).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(FakeStream.opened).toHaveLength(2);
  board.stream().emit("error");
  await vi.advanceTimersByTimeAsync(1000);
  expect(FakeStream.opened).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect(FakeStream.opened).toHaveLength(3);

  // Changes made while it was away are not replayed, so a connect reads.
  board.stream().emit("open");
  await vi.waitFor(() => expect(board.show).toHaveBeenCalledTimes(2));
  board.stop();
  await vi.advanceTimersByTimeAsync(60e3);
  expect(FakeStream.opened.every((stream) => stream.closed)).toBe(true);
});

it("an action whose outcome a change signal read first ends when the factory agrees, though the next read is unchanged", async () => {
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  board.stream().emit("open");
  await vi.waitFor(() => expect(board.show).toHaveBeenCalledTimes(1));

  // The factory commits and signals before its answer to the action reaches the board.
  const ack: OperatorAction = { kind: "ack", decisionId: "dec-alerts-scope" };
  const agreed = operate(ack, async (action) => {
    server.change(applyDemo(server.ledger, action, NOW));
    board.stream().emit("dashboard_changed");
    await vi.waitFor(() => expect(board.show).toHaveBeenCalledTimes(2));
  }, () => void board.read());
  expect(await agreed).toBeNull();
  await vi.waitFor(() => expect(board.show).toHaveBeenCalledTimes(3));
  expect(board.show).toHaveBeenLastCalledWith(null);
  expect(pendingActions()).not.toContainEqual(ack);
  board.stop();
});

it("keeps a saved action pending while a board surface is refreshing", async () => {
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  await board.read();

  const ack: OperatorAction = { kind: "ack", decisionId: "dec-alerts-scope" };
  expect(await operate(ack, async (action) => {
    server.change(applyDemo(server.ledger, action, NOW));
    server.refreshing(true);
  }, () => {})).toBeNull();

  await board.read();
  await board.read();
  expect(pendingActions()).toContainEqual(ack);

  server.refreshing(false);
  await board.read();
  expect(pendingActions()).not.toContainEqual(ack);
  board.stop();
});

it("a read started before an agreed answer is thrown away and cannot bring the question back", async () => {
  const server = factory(demoLedger(NOW));
  const board = liveBoard();
  board.stream().emit("open");
  await vi.waitFor(() => expect(board.show).toHaveBeenCalledTimes(1));

  // Something else changed, and its read reaches the factory before the answer does.
  server.change(server.ledger);
  const release = server.holdNext();
  board.stream().emit("dashboard_changed");
  await vi.waitFor(() => expect(server.asked).toHaveLength(2));

  const answer: OperatorAction = { kind: "answer", askId: "ask-slack", answer: { text: "Added." } };
  expect(await operate(answer, async (action) => server.change(applyDemo(server.ledger, action, NOW)), () => void board.read())).toBeNull();
  release();
  await vi.waitFor(() => expect(board.show).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Only the read after the answer was shown, and once it shows the answer the pending action ends.
  expect(board.show).toHaveBeenCalledTimes(2);
  expect(board.show.mock.lastCall?.[0]?.fetched?.hydrated.etag).toBe('"v3"');
  expect(pendingActions()).not.toContainEqual(answer);
  expect(board.openAsks()).not.toContain("ask-slack");

  // The shown read is the one after the answer, so the next signal asks with its ETag and is told nothing changed.
  board.stream().emit("dashboard_changed");
  await vi.waitFor(() => expect(board.show).toHaveBeenCalledTimes(3));
  expect(board.show).toHaveBeenLastCalledWith(null);
  expect(server.asked.at(-1)).toBe('"v3"');
  board.stop();
});
