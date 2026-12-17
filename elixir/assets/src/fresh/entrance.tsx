import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";

import { between, bezier, lens, pivot, pose, REACH, screen, type Pose } from "./camera";
import { construct, T, type Build } from "./construct";
import { calm } from "./motion";

// The board's way in. While the ledger is read, the page is a site on a table seen from above at an angle: the
// outline of the screen marked out, and a head of light passing down it again and again, each pass lighting the
// entries it reads. When the board opens it then builds itself there, in place, and the camera comes down onto it
// (construct.ts). Once a page load, so updates, view switches and rereads never play it again. Anyone who asked for
// reduced motion gets the site, still, while reading and then the board.
//
// reading  → no board yet; the site, or why it could not be read
// settling → the board is on the page but hidden while its type settles
// building → the board is the model; any input hurries it, any change to its layout cuts to the board
// leaving  → the board fades in over the site, without a build
// done     → only the board
type Phase = "reading" | "settling" | "building" | "leaving" | "done";

// A plain entrance shows the site only for a read slower than this, so a fast one does not flash it.
const PLAIN_LATE_MS = 250;
const HURRY_MS = 420;
const FONTS_MS = 900;
// The reading: the camera's way down onto the table, its slow turn above it, and the head's passes.
const OPEN_MS = 1500;
const DRIFT_MS = 9000;
const HEAD_MS = 500;
const PASS_MS = 3000;
const SWEEP = 0.8;
// The preview is the demo (`vite --mode demo`): it can replay. Elsewhere this is false at build time, so the replay
// control, the hold and the frame inspector are not shipped.
const PREVIEW = import.meta.env.MODE === "demo";
// A replay in the preview reads the ledger again for this long; `?hold=<seconds>` holds the reading longer, on
// open and on every replay, so it can be watched.
const REPLAY_READ_MS = 900;
const HOLD_MS = PREVIEW ? Math.max(0, Number(new URLSearchParams(window.location.search).get("hold")) || 0) * 1000 : 0;

// Once per page load: a remount, a view switch or a reread never plays it again.
let entered = false;

function arrive() {
  entered = true;
}

function root() {
  return document.getElementById("root") as HTMLElement;
}

const pause = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
const fontsSettled = () => Promise.race([document.fonts?.ready ?? Promise.resolve(), pause(FONTS_MS)]);
// A board opened in a background tab is built when the operator first looks at it.
const looked = () =>
  new Promise<void>((resolve) => {
    if (!document.hidden) return resolve();
    const seen = () => {
      if (document.hidden) return;
      document.removeEventListener("visibilitychange", seen);
      resolve();
    };
    document.addEventListener("visibilitychange", seen);
  });

// What the build needs from the scene: the two worlds round the board, and where the camera is right now.
type Stage = { under: HTMLDivElement | null; over: HTMLDivElement | null; now: (ahead?: number) => Pose };

// `ready` is true once the board is on the page.
export function Entrance({ failure, ready }: { failure: string | null; ready: boolean }) {
  const [phase, setPhase] = useState<Phase>(() => (entered ? "done" : "reading"));
  const [mode] = useState<"build" | "plain">(() => (calm() ? "plain" : "build"));
  const [hold, setHold] = useState(() => (entered ? 0 : HOLD_MS));
  const [opened, setOpened] = useState(() => performance.now());
  const stageRef = useRef<Stage>({ under: null, over: null, now: () => pose("survey", screen().width, screen().height) });
  const buildRef = useRef<Build | null>(null);

  // The board has arrived: it is hidden in the same commit, before it can paint.
  if (phase === "reading" && ready && hold === 0) setPhase("settling");
  useEffect(() => {
    if (hold === 0) return undefined;
    const timer = window.setTimeout(() => setHold(0), hold);
    return () => window.clearTimeout(timer);
  }, [hold, opened]);
  useHidden(phase);
  useShield(phase);
  useSettle(phase, mode, opened, setPhase);
  useBuild(phase, stageRef, buildRef, setPhase);
  useLeave(phase, setPhase);
  const replay = () => {
    if (phase !== "done") return;
    window.scrollTo(0, 0);
    entered = false;
    setOpened(performance.now());
    setHold(Math.max(HOLD_MS, REPLAY_READ_MS));
    setPhase("reading");
  };
  usePreview(phase, buildRef, replay);

  if (phase === "done") return PREVIEW ? createPortal(<ReplayButton onReplay={replay} />, document.body) : null;
  return createPortal(
    <>
      <Scene key={opened} failed={Boolean(failure) && phase === "reading"} mode={mode} phase={phase} stageRef={stageRef} />
      {phase === "reading" ? <Reading failure={failure} /> : null}
    </>,
    document.body,
  );
}

// While the ledger is read the head says so; without motion, and when the read fails, the words do.
function Reading({ failure }: { failure: string | null }) {
  const shown = failure ? "text-fail" : calm() ? "text-dim" : "sr-only";
  return (
    <p className={`fixed left-0 top-0 z-[62] p-10 text-sm ${shown}`} role="status">
      {failure ?? "Reading the ledger…"}
    </p>
  );
}

const hiddenIn = (phase: Phase) => phase === "reading" || phase === "settling";
const stagedIn = (phase: Phase) => hiddenIn(phase) || phase === "building";

// The real board stays laid out underneath, unseen and unscrollable, until it is built or shown. The page behind
// the scrollbar's gutter takes the table's edge, so no strip of page colour shows beside it.
function useHidden(phase: Phase) {
  useLayoutEffect(() => {
    root().style.opacity = hiddenIn(phase) ? "0" : "";
    document.documentElement.style.overflow = stagedIn(phase) ? "hidden" : "";
    document.documentElement.style.background = stagedIn(phase) ? "black" : "";
  }, [phase]);
  useEffect(
    () => () => {
      root().style.opacity = "";
      document.documentElement.style.overflow = "";
      document.documentElement.style.background = "";
    },
    [],
  );
}

// A press on the board while it cannot be seen would land on a control nobody chose, so it goes nowhere. While
// the model plays, its own handler takes the press and hurries it instead.
function useShield(phase: Phase) {
  useEffect(() => {
    if (!hiddenIn(phase)) return undefined;
    const block = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    const names = ["pointerdown", "mousedown", "click", "auxclick", "dblclick"];
    names.forEach((name) => window.addEventListener(name, block, { capture: true }));
    return () => names.forEach((name) => window.removeEventListener(name, block, { capture: true }));
  }, [phase]);
}

// The board waits only for its type, and for the operator to look at its tab; a plain entrance goes straight to it.
function useSettle(phase: Phase, mode: "build" | "plain", opened: number, setPhase: (phase: Phase) => void) {
  useEffect(() => {
    if (phase !== "settling") return undefined;
    let live = true;
    if (mode === "plain") {
      if (performance.now() - opened >= PLAIN_LATE_MS) return void setPhase("leaving");
      arrive();
      return void setPhase("done");
    }
    void fontsSettled()
      .then(looked)
      .then(() => live && setPhase("building"));
    return () => {
      live = false;
    };
  }, [mode, opened, phase, setPhase]);
}

// Plays the model. Input hurries it to the board; a change to the board's layout, or to the window, cuts straight
// to it. Leaving the phase, however it ends, puts the board back exactly as it was laid out.
function useBuild(phase: Phase, stageRef: RefObject<Stage>, buildRef: RefObject<Build | null>, setPhase: (phase: Phase) => void) {
  useLayoutEffect(() => {
    const { under, over, now } = stageRef.current;
    if (phase !== "building" || !under || !over) return undefined;
    let made: Build;
    try {
      made = construct(root(), { under, over, now });
    } catch {
      // The board is what matters: if the model cannot be built, the board is shown as it is.
      setPhase("leaving");
      return undefined;
    }
    buildRef.current = made;
    // A live update can cancel a piece's animation. Land the active board and ignore teardown of an older build.
    const land = () => {
      if (buildRef.current !== made) return;
      arrive();
      setPhase("done");
    };
    void Promise.all(made.animations.map((animation) => animation.finished)).then(land, land);
    const stop = interrupt(made);
    return () => {
      stop();
      made.restore();
      buildRef.current = null;
    };
  }, [buildRef, phase, setPhase, stageRef]);
}

function remaining(made: Build) {
  const time = Number(made.animations[0]?.currentTime ?? 0);
  return made.duration - time;
}

function interrupt(made: Build) {
  let swallow = false;
  let hurried = false;
  // The first input sets the pace once; a scroll gesture's stream of events must not keep resetting it.
  const hurry = () => {
    if (hurried) return;
    hurried = true;
    const left = remaining(made);
    if (left > HURRY_MS) made.animations.forEach((animation) => animation.updatePlaybackRate(left / HURRY_MS));
  };
  const cut = () => made.animations.forEach((animation) => animation.finish());
  // A press lands on a board still in the air, so it only hurries the model; once the board is down it goes through.
  const press = (event: Event) => {
    if (remaining(made) < 240) return;
    swallow = true;
    event.preventDefault();
    event.stopPropagation();
    hurry();
  };
  const click = (event: Event) => {
    if (!swallow) return;
    swallow = false;
    event.preventDefault();
    event.stopPropagation();
  };
  // The model is the board itself, so new content simply shows in it; only a change that moves the board's
  // layout leaves the model's scenery behind, and then it cuts to the board.
  let frame = 0;
  const changed = new MutationObserver((records) => {
    if (frame || records.every((record) => record.target === root() && record.attributeName === "style")) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (made.moved()) cut();
    });
  });
  changed.observe(root(), { attributes: true, characterData: true, childList: true, subtree: true });
  const events: Array<[string, EventListener]> = [["pointerdown", press], ["click", click], ["wheel", hurry], ["touchstart", hurry], ["keydown", hurry], ["resize", cut], ["scroll", cut]];
  events.forEach(([name, listener]) => window.addEventListener(name, listener, { capture: true }));
  return () => {
    cancelAnimationFrame(frame);
    changed.disconnect();
    events.forEach(([name, listener]) => window.removeEventListener(name, listener, { capture: true }));
  };
}

// Without a build, the board fades in as the site fades away from behind it.
function useLeave(phase: Phase, setPhase: (phase: Phase) => void) {
  useEffect(() => {
    if (phase !== "leaving") return undefined;
    arrive();
    const timing = { duration: calm() ? 150 : 180, easing: "ease-out" };
    const fades = [...document.querySelectorAll(".entrance, .entrance-over")].map((scene) => scene.animate([{ opacity: 1 }, { opacity: 0 }], { ...timing, fill: "forwards" }));
    const shown = root().animate([{ opacity: 0 }, { opacity: 1 }], timing);
    void Promise.all(fades.map((fade) => fade.finished)).then(() => setPhase("done"), () => undefined);
    return () => {
      fades.forEach((fade) => fade.cancel());
      shown.cancel();
    };
  }, [phase, setPhase]);
}

// The camera's way down onto the table, then a slow turn back and forth above it for as long as the read takes.
// The pose at any moment is worked out from the same easing, so the build can start from wherever it is.
function useSurvey(world: RefObject<HTMLDivElement | null>, stageRef: RefObject<Stage>, plot: Plot) {
  useLayoutEffect(() => {
    const { width, height } = plot;
    const settled = pose("survey", width, height);
    const high = { ...settled, tilt: 62, scale: settled.scale * 0.86 };
    const turned = { ...settled, turn: settled.turn + 5 };
    stageRef.current.now = () => settled;
    const node = world.current;
    if (!node || calm()) return undefined;
    const opening = node.animate([{ transform: lens(high, width, height) }, { transform: lens(settled, width, height) }], { duration: OPEN_MS, easing: "cubic-bezier(0.2, 0, 0, 1)", fill: "forwards" });
    const drift = node.animate([{ transform: lens(settled, width, height) }, { transform: lens(turned, width, height) }], { delay: OPEN_MS, duration: DRIFT_MS, direction: "alternate", easing: "ease-in-out", iterations: Infinity });
    const [descend, sway] = [bezier(0.2, 0, 0, 1), bezier(0.42, 0, 0.58, 1)];
    stageRef.current.now = (ahead = 0) => {
      const time = Number(drift.currentTime ?? 0) + ahead;
      if (time < OPEN_MS) return between(high, settled, descend(time / OPEN_MS));
      const share = ((time - OPEN_MS) % DRIFT_MS) / DRIFT_MS;
      return between(settled, turned, sway(Math.floor((time - OPEN_MS) / DRIFT_MS) % 2 ? 1 - share : share));
    };
    return () => {
      opening.cancel();
      drift.cancel();
    };
  }, [plot, stageRef, world]);
}

type SceneProps = { failed: boolean; mode: "build" | "plain"; phase: Phase; stageRef: RefObject<Stage> };

// The site: a table seen from above at an angle, the screen's outline surveyed on it, the board's mark and its
// live light where the board's own will stand, and the ledger's entries lighting up as the head reads them. The
// world in front of the page holds the lights of the build; the focus softens the near and far edges of the picture.
function Scene({ failed, mode, phase, stageRef }: SceneProps) {
  const [plot] = useState(survey);
  const under = useRef<HTMLDivElement>(null);
  const over = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    stageRef.current.under = under.current;
    stageRef.current.over = over.current;
  }, [stageRef]);
  useSurvey(under, stageRef, plot);
  const { width, height } = plot;
  const world = { transform: lens(pose("survey", width, height), width, height), transformOrigin: pivot(width, height) };
  const style = { "--plot-w": `${width}px`, "--from": `${plot.from}px`, "--to": `${plot.to}px`, "--pass": `${PASS_MS}ms`, "--sweep": `${SWEEP * PASS_MS}ms`, "--head": `${HEAD_MS}ms` } as CSSProperties;
  return (
    <>
      <div aria-hidden className={`entrance ${mode === "plain" ? "entrance-late" : ""}`} data-failed={failed || undefined} data-phase={phase} inert style={style}>
        <div className="entrance-light" />
        <div ref={under} className="entrance-world" style={world}>
          <Site plot={plot} />
        </div>
      </div>
      <div aria-hidden className="entrance-over" inert>
        <div ref={over} className="entrance-world" style={world} />
        <div className="entrance-focus" />
      </div>
    </>
  );
}

function Site({ plot }: { plot: Plot }) {
  const { width, height, header, left, right } = plot;
  return (
    <div className="entrance-site">
      <div className="entrance-floor" style={{ backgroundPosition: `${left}px ${header}px` }} />
      <svg className="entrance-plot" height={height * REACH} width={width}>
        <rect className="entrance-bound" height={height * REACH} pathLength={1} width={width} x={0.5} y={0.5} />
        <rect height={height} pathLength={1} width={width} x={0.5} y={0.5} />
        <line pathLength={1} x1={0} x2={width} y1={header} y2={header} />
        <line pathLength={1} x1={left} x2={left} y1={header} y2={height * REACH} />
        <line pathLength={1} x1={right} x2={right} y1={header} y2={height * REACH} />
      </svg>
      <span className="entrance-mark text-sm font-semibold tracking-tight" style={{ left: plot.mark, top: header / 2 }}>
        sympp
      </span>
      <span className="entrance-pulse" style={{ left: width - plot.mark - 8, top: header / 2 - 4 }} />
      {plot.entries.map((entry, index) => (
        <Entry key={entry.top} entry={entry} index={index} plot={plot} />
      ))}
      <div className="entrance-head" style={{ left: left - 40, width: right - left + 80 }}>
        <div className="entrance-sheet" />
        <div className="entrance-beam" />
      </div>
    </div>
  );
}

// One entry of the ledger as the head reads it: the length of its lines, and its stage lights. The entry lights
// up as the head passes, rises a little and dims to an afterglow; its lights lift off into the air above the
// ledger and hover there, and come back down just as the head returns to read it again.
function Entry({ entry, index, plot }: { entry: Line; index: number; plot: Plot }) {
  const share = (entry.top - plot.from) / (plot.to - plot.from);
  const at = { left: plot.left, top: entry.top, "--at": `${HEAD_MS + share * SWEEP * PASS_MS}ms` };
  const high = `${24 + noise(index, 9) * 70}px`;
  return (
    <>
      <div className={`entrance-entry ${entry.title ? "entrance-entry-title" : ""}`} style={{ ...at, width: plot.right - plot.left } as CSSProperties}>
        <b style={{ width: `${entry.long * 100}%` }} />
        <b className="ml-auto" style={{ width: `${entry.short * 100}%` }} />
      </div>
      {entry.marks.length ? (
        <div className="entrance-sparks" style={{ ...at, "--high": high } as CSSProperties}>
          {entry.marks.map((tint, mark) => (
            <i key={mark} style={{ background: `var(--color-${tint})`, color: `var(--color-${tint})` }} />
          ))}
        </div>
      ) : null}
    </>
  );
}

type Line = { top: number; title: boolean; marks: string[]; long: number; short: number };
type Plot = ReturnType<typeof survey>;

const STAGES = ["build", "checks", "review", "merge", "merge", "build", "you"];

// A stable random number per entry, so every pass reads the same ledger.
function noise(index: number, salt: number) {
  const value = Math.sin(index * 91.7 + salt * 47.3) * 24634.6345;
  return value - Math.floor(value);
}

// The ledger's entries, laid out down the content column the way the board lays out goals and their packages:
// a heading, then a few lines, each with its stage marks.
function ledger(from: number, to: number, phone: boolean): Line[] {
  const entries: Line[] = [];
  let top = from;
  for (let index = 0; top < to; index += 1) {
    const title = index % 6 === 0;
    if (title && index > 0) top += phone ? 14 : 18;
    const count = title ? 0 : 1 + Math.floor(noise(index, 1) * 3);
    const marks = Array.from({ length: count }, (_, mark) => STAGES[Math.floor(noise(index, mark + 2) * STAGES.length)]);
    entries.push({ top, title, marks, long: (title ? 0.34 : 0.16) + noise(index, 6) * 0.22, short: 0.05 + noise(index, 7) * (phone ? 0.16 : 0.08) });
    top += title ? (phone ? 30 : 32) : phone ? 24 : 26;
  }
  return entries;
}

// Where the board will stand, from the same measures the board itself uses: its header and its content column.
function survey() {
  const { width, height } = screen();
  const phone = width < 640;
  const gutter = phone ? 16 : 32;
  const column = Math.min(width - gutter * 2, 1280);
  const left = (width - column) / 2;
  const header = phone ? 52 : 48;
  const [from, to] = [header + 34, height * REACH - 40];
  return { width, height, header, left, right: left + column, mark: gutter, from, to, entries: ledger(from, to, phone) };
}

// The preview replays the entrance on a click or the E key, and lets a frame inspector seek through the model.
function usePreview(phase: Phase, buildRef: RefObject<Build | null>, replay: () => void) {
  const latest = useRef(replay);
  useLayoutEffect(() => {
    latest.current = replay;
  });
  useEffect(() => {
    if (!PREVIEW) return undefined;
    const onKey = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;
      if (event.key.toLowerCase() === "e" && !typing && !event.metaKey && !event.ctrlKey && !event.altKey) latest.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (!PREVIEW) return;
    Object.assign(window, {
      entrance: {
        phase,
        total: T.total,
        seek: (ms: number) => buildRef.current?.animations.forEach((animation) => {
          animation.pause();
          animation.currentTime = ms;
        }),
        play: () => buildRef.current?.animations.forEach((animation) => animation.play()),
      },
    });
  }, [buildRef, phase]);
}

function ReplayButton({ onReplay }: { onReplay: () => void }) {
  return (
    <button className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] left-4 z-30 flex items-center gap-2 rounded border border-line bg-panel px-2.5 py-1.5 text-xs text-dim hover:text-ink sm:bottom-4" title="Play the entrance again (E)" type="button" onClick={onReplay}>
      Replay entrance
      <kbd className="rounded bg-line px-1 font-mono text-[10px] text-ink">E</kbd>
    </button>
  );
}
