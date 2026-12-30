// The board builds itself in place. The real board is laid out once, exactly as it will be used, and the camera
// tilts the whole page onto a table: each surface on it is held above where it lies and set down in turn behind a
// front of light, the stage marks light up as they land, and the camera comes down until the page is flat again
// and simply is the board. Only transforms, opacity and light move, so nothing on the board is laid out twice.
//
// The scenery that is not the board (the table, the plinth, the sides and shadows of pieces, lines being drawn)
// lies in a world behind the page; the lights lie in a world in front of it. All three carry the same camera.

import { bezier, lens, pivot, pose, REACH, screen, type Pose } from "./camera";
import { drawn } from "./draw";
import { colour, decompose, KEY, SIDES, THICK, type Found, type Kind, type Piece, type Styled } from "./pieces";
// `now(ahead)` is where the reading has the camera, or will have it `ahead` ms from now.
export type Stage = { under: HTMLElement; over: HTMLElement; now: (ahead?: number) => Pose };
export type Build = { animations: Animation[]; duration: number; moved: () => boolean; restore: () => void };
// The page itself stands on the table as a plinth before anything is placed on it.
const PLINTH = 18;

// The timeline, in milliseconds from the moment the board is ready. Everything shares it, so the preview can seek.
// The model goes up while the camera turns slowly round it, holds for a breath once it stands, then the camera
// comes down onto the board.
export const T = {
  // A front of light crosses the model from its head; each kind of piece follows it a little later.
  front: 1000,
  beacon: 1380,
  stands: 1440,
  sink: [1780, 2440],
  scaffold: [1720, 2340],
  land: 2620,
  total: 2620,
} as const;
function el(className: string, css: Partial<CSSStyleDeclaration> = {}) {
  const node = document.createElement("div");
  node.className = className;
  Object.assign(node.style, css);
  return node;
}

function box(rect: { left: number; top: number; width: number; height: number }) {
  return { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` };
}

// A stable random number per piece, so a replay drops every piece the same way.
function noise(index: number, salt: number) {
  const value = Math.sin(index * 127.1 + salt * 311.7) * 43758.5453;
  return value - Math.floor(value);
}

// How far behind the front each kind starts: lines are marked out, shells are set, the content goes on them,
// and the lights come on last.
const LAG: Record<Kind, number> = { rule: 0, slab: 40, block: 120, light: 300, beacon: 0 };
// How long a piece takes to come down, and from how high. Short drops keep the pieces in the air to a narrow front.
const FLIGHT: Record<Kind, number> = { rule: 560, slab: 520, block: 420, light: 380, beacon: 420 };
const DROP: Record<Kind, number> = { rule: 0, slab: 96, block: 44, light: 56, beacon: 52 };
// Where the front stands, as a share of the model, when the content under it lands.
const LANDS = LAG.block + 0.7 * FLIGHT.block;

const at = (ms: number) => Math.min(1, Math.max(0, ms / T.total));

// Keyframes in time order, however the times above crowd together for a late piece.
function ordered(frames: Keyframe[]): Keyframe[] {
  let last = 0;
  return frames.map((frame) => {
    last = Math.max(last, Number(frame.offset ?? last));
    return { ...frame, offset: last };
  });
}
const lift = (x: number, y: number, z: number, rx = 0, ry = 0) => `translate3d(${x}px, ${y}px, ${z}px) rotateX(${rx}deg) rotateY(${ry}deg)`;

// When a piece starts to fall: the board is built from its top, which lies furthest from the camera, towards the
// viewer, and from left to right within a band. Nothing lands before what it sits on has come to rest under it,
// and the operator's orange comes last.
function schedule(pieces: Piece[], reach: number) {
  let beacons = 0;
  pieces.forEach((piece, index) => {
    const down = Math.min(1, Math.max(0, (piece.rect.top + piece.rect.height * 0.3) / reach));
    const across = Math.min(1, Math.max(0, piece.rect.left / window.innerWidth));
    let start = LAG[piece.kind] + T.front * (down * 0.92 + across * 0.05 + noise(index, 1) * 0.03);
    if (piece.kind === "beacon") start = T.beacon + Math.min(beacons++, 2) * 45;
    // A bar fixed to the screen does not belong to the model; it arrives with the camera.
    if (piece.host && piece.fixed) start = T.stands + 160;
    const under = piece.parent;
    if (under && under.kind !== "rule") start = Math.max(start, under.start + fadeOf(under) + 40);
    piece.start = start;
  });
}

// How long a piece takes to appear. While anything fades, the browser draws what is in it flat into it, so a
// piece fades in on its own short animation and what stands on it waits until it has.
const fadeOf = (piece: Piece) => (piece.host ? 260 : FLIGHT[piece.kind] * 0.35);

function fade(node: Element, piece: Piece, to = piece.opacity) {
  return node.animate([{ opacity: 0 }, { opacity: to }], { delay: piece.start, duration: fadeOf(piece), easing: "ease-out", fill: "backwards" });
}

// One piece is set down from just above, lands with a small give, rests at its height, then sinks flush with the
// page. `floor` places the same motion in the scenery, which does not stand on the piece's surface.
function fall(piece: Piece, index: number, floor = 0): Keyframe[] {
  const span = FLIGHT[piece.kind];
  const drop = DROP[piece.kind] * (1 + noise(index, 2) * 0.5);
  const tumble = piece.kind === "slab" || piece.kind === "light" ? 1 : 0;
  const top = floor + piece.lift;
  const high = lift((noise(index, 3) - 0.5) * 10 * tumble, -6 * tumble, top + drop, (noise(index, 5) - 0.5) * 8 * tumble, (noise(index, 6) - 0.5) * 6 * tumble);
  const end = Math.min(piece.start + span, T.sink[0] - 10);
  const sink = T.sink[0] + (piece.rect.top / window.innerHeight) * 60;
  return ordered([
    { offset: 0, transform: high },
    { offset: at(piece.start), transform: high, easing: "cubic-bezier(0.55, 0, 0.8, 0.35)" },
    { offset: at(piece.start + (end - piece.start) * 0.7), transform: lift(0, 0, top - Math.min(2, piece.lift)), easing: "cubic-bezier(0.25, 0.7, 0.4, 1)" },
    { offset: at(end), transform: lift(0, 0, top) },
    { offset: at(sink), transform: lift(0, 0, top), easing: "cubic-bezier(0.65, 0, 0.25, 1)" },
    { offset: at(Math.min(T.sink[1], sink + 700)), transform: lift(0, 0, 0) },
    { offset: 1, transform: lift(0, 0, 0) },
  ]);
}

// A piece drawn flat into something that clips it cannot leave its surface: it comes up where it lies.
function surface(piece: Piece): Keyframe[] {
  return ordered([
    { offset: 0, opacity: 0, transform: "scale(0.94)" },
    { offset: at(piece.start + 120), opacity: 0, transform: "scale(0.94)", easing: "cubic-bezier(0.2, 0.8, 0.3, 1)" },
    { offset: at(piece.start + 380), opacity: piece.opacity, transform: "scale(1)" },
    { offset: 1, opacity: piece.opacity, transform: "scale(1)" },
  ]);
}

// An effect that exists for only part of the timeline. Outside it the element is exactly as the board has it,
// so a filter or a repaint costs nothing for the rest of the build.
function span(node: Element, frames: Array<[number, Keyframe]>, fill: FillMode = "none") {
  const [from, to] = [frames[0][0], frames[frames.length - 1][0]];
  const keyframes = frames.map(([time, frame]) => ({ ...frame, offset: (time - from) / Math.max(1, to - from) }));
  return node.animate(keyframes, { delay: from, duration: Math.max(1, to - from), fill });
}

// A rule's own border stays dark while a line of light is drawn along it, then takes over from the line.
function border(piece: Piece) {
  const sides = (dark: boolean) => Object.fromEntries(SIDES.map((side, index) => [`border${side}Color`, dark && piece.edges[index] ? "transparent" : piece.edges[index] || "transparent"]));
  const drawn = piece.start + FLIGHT.rule;
  return span(piece.node, [[drawn - 120, { ...sides(true), easing: "ease-in-out" }], [drawn + 120, sides(false)]], "backwards");
}

function draw(piece: Piece, axis: "X" | "Y"): Keyframe[] {
  const drawn = piece.start + FLIGHT.rule;
  return ordered([
    { offset: 0, transform: `translateZ(${piece.base + 0.4}px) scale${axis}(0)`, opacity: 0 },
    { offset: at(piece.start), transform: `translateZ(${piece.base + 0.4}px) scale${axis}(0)`, opacity: 0, easing: "cubic-bezier(0.3, 0, 0.1, 1)" },
    { offset: at(piece.start + 80), opacity: 1 },
    { offset: at(drawn), transform: `translateZ(${piece.base + 0.4}px) scale${axis}(1)`, opacity: 1, easing: "ease-in" },
    { offset: at(drawn + 200), opacity: 0 },
    { offset: 1, transform: `translateZ(${piece.base + 0.4}px) scale${axis}(1)`, opacity: 0 },
  ]);
}

// The lines a rule is marked out with, one along each of its borders.
function lines(piece: Piece, layer: HTMLElement) {
  const { left, top, width, height, right, bottom } = piece.rect;
  const style = getComputedStyle(piece.node);
  const thick = (side: (typeof SIDES)[number]) => Number.parseFloat(style[`border${side}Width`]);
  const spans = {
    Top: { left, top, width, height: thick("Top") },
    Right: { left: right - thick("Right"), top, width: thick("Right"), height },
    Bottom: { left, top: bottom - thick("Bottom"), width, height: thick("Bottom") },
    Left: { left, top, width: thick("Left"), height },
  };
  return SIDES.filter((side, index) => piece.edges[index]).map((side, index) => {
    const line = el(`entrance-line entrance-line-${side.toLowerCase()}`, { ...box(spans[side]), background: `color-mix(in srgb, var(--color-build) 55%, ${piece.edges[SIDES.indexOf(side)] || "white"})` });
    layer.append(line);
    return line.animate(draw(piece, side === "Top" || side === "Bottom" ? "X" : "Y"), { duration: T.total, fill: "both", delay: index * 40 });
  });
}

// The sides of a standing piece that face the camera, so it reads as a solid block: the front, and the side the
// model is turned towards. They hang from its top and go down into the plinth as the model is flattened.
function sides(width: number, height: number, depth: number, tint: string) {
  // The light falls from in front, so front faces catch it and the sides stay in shade.
  const front = tint ? `color-mix(in srgb, ${tint} 78%, var(--color-ink))` : "";
  const side = tint ? `color-mix(in srgb, ${tint} 88%, var(--color-ink))` : "";
  return [
    el("entrance-face entrance-face-front", { left: "0px", top: `${height}px`, width: `${width}px`, height: `${depth}px`, transformOrigin: "50% 0%", transform: "rotateX(-90deg)", background: front }),
    el("entrance-face entrance-face-side", { left: `${width}px`, top: "0px", width: `${depth}px`, height: `${height}px`, transformOrigin: "0% 50%", transform: "rotateY(90deg)", background: side }),
  ];
}

const SETTLE: Keyframe[] = [{ offset: 0, opacity: 1 }, { offset: at(T.scaffold[0]), opacity: 1, easing: "ease-in-out" }, { offset: at(T.scaffold[1]), opacity: 0 }, { offset: 1, opacity: 0 }];

// A contact shadow on the plinth, which tightens and darkens as its piece comes down.
function shade(start: number): Keyframe[] {
  return ordered([
    { offset: 0, opacity: 0, transform: "translateZ(0.5px) scale(1.4)" },
    { offset: at(start), opacity: 0, transform: "translateZ(0.5px) scale(1.4)", easing: "cubic-bezier(0.55, 0, 0.8, 0.35)" },
    { offset: at(start + 360), opacity: 1, transform: "translateZ(0.5px) scale(1)" },
    { offset: at(T.scaffold[0]), opacity: 1, easing: "ease-in-out" },
    { offset: at(T.scaffold[1]), opacity: 0 },
    { offset: 1, opacity: 0, transform: "translateZ(0.5px) scale(1)" },
  ]);
}

// A light comes on as it lands and dims to a glow, which goes down with the model and is gone as the camera arrives.
function ignite(piece: Piece, top: number): Keyframe[] {
  const lit = piece.start + FLIGHT[piece.kind] * 0.74;
  const strong = piece.kind === "beacon";
  const sink = T.sink[0] + (piece.rect.top / window.innerHeight) * 60;
  return ordered([
    { offset: 0, opacity: 0, scale: "0.4", transform: `translateZ(${top}px)` },
    { offset: at(lit), opacity: 0, scale: "0.4", easing: "cubic-bezier(0.2, 0.8, 0.3, 1)" },
    { offset: at(lit + 90), opacity: 1, scale: "1.15", easing: "ease-out" },
    { offset: at(lit + 560), opacity: strong ? 0.8 : 0.5, scale: "1" },
    { offset: at(sink), transform: `translateZ(${top}px)`, easing: "cubic-bezier(0.65, 0, 0.25, 1)" },
    { offset: at(T.land - 420), opacity: strong ? 0.7 : 0.45, easing: "ease-in" },
    { offset: at(Math.min(T.sink[1], sink + 700)), transform: "translateZ(0px)" },
    { offset: at(T.land - 80), opacity: 0 },
    { offset: 1, opacity: 0, scale: "1", transform: "translateZ(0px)" },
  ]);
}

// Orange text lights along its own letters as it lands, holds while the camera comes down, and gives one last
// pulse as the board settles, so the last thing the model says is that the operator is needed.
function neon(node: Element, start: number) {
  const lit = start + 300;
  const glow = (blur: number, share: number) => `drop-shadow(0 0 ${blur}px color-mix(in srgb, var(--color-you) ${share}%, transparent))`;
  return span(node, [
    [lit, { filter: glow(0, 0), easing: "cubic-bezier(0.2, 0.8, 0.3, 1)" }],
    [lit + 120, { filter: glow(10, 95), easing: "ease-out" }],
    [lit + 600, { filter: glow(5, 65) }],
    [Math.max(lit + 610, T.land - 330), { filter: glow(4, 50), easing: "cubic-bezier(0.3, 0, 0.2, 1)" }],
    [Math.max(lit + 620, T.land - 170), { filter: glow(9, 100), easing: "cubic-bezier(0.4, 0, 0.6, 1)" }],
    [Math.max(lit + 630, T.land), { filter: glow(0, 0) }],
  ]);
}

// A control with a face of its own catches the light as it is set down.
function flash(node: Element, start: number) {
  const lit = start + FLIGHT.block * 0.7;
  return span(node, [
    [lit, { filter: "brightness(1)", easing: "cubic-bezier(0.2, 0.8, 0.3, 1)" }],
    [lit + 90, { filter: "brightness(2.1)", easing: "ease-out" }],
    [lit + 560, { filter: "brightness(1)" }],
  ]);
}

type Layers = { shadows: HTMLElement; marks: HTMLElement; bodies: HTMLElement; lights: HTMLElement };
const timing = { duration: T.total, fill: "both" as const };

// The light round a stage mark, in the world in front of the page so the surface it sits on cannot hide it.
function halo(piece: Piece, index: number, layer: HTMLElement) {
  const { left, top, width, height } = piece.rect;
  const reach = Math.max(width, height) + (piece.kind === "beacon" ? 44 : 34);
  const glow = el("entrance-glow", { ...box({ left: left + (width - reach) / 2, top: top + (height - reach) / 2, width: reach, height: reach }), background: `radial-gradient(closest-side, color-mix(in srgb, ${piece.tint} 75%, transparent), transparent)` });
  layer.append(glow);
  return glow.animate(ignite(piece, piece.free ? piece.base + piece.lift + 1 : piece.base + 1), { ...timing, delay: (noise(index, 7) - 0.5) * 20 });
}

// The scenery a standing piece brings with it: its sides, and its shadow on the plinth.
function scenery(piece: Piece, index: number, layers: Layers) {
  const { width, height } = piece.rect;
  const control = piece.kind === "block" && piece.painted && width * height >= 400;
  if (!control && (piece.kind !== "slab" || width * height < 3000)) return [];
  const body = el("entrance-body", box(piece.rect));
  body.append(...sides(width, height, control ? KEY : THICK.slab, piece.tint));
  layers.bodies.append(body);
  const played = [body.animate(fall(piece, index, piece.base), timing), ...[...body.children].map((face) => fade(face, piece, "1"))];
  if (piece.base > 0 || control) return played;
  const shadow = el("entrance-shadow", box(piece.rect));
  layers.shadows.append(shadow);
  return [...played, shadow.animate(shade(piece.start), timing)];
}

// How a piece comes to be where it lies: set down from above, come up where it is drawn flat, or, for a piece that
// carries the camera, faded in as the camera brings it.
function motions(piece: Piece, index: number): Animation[] {
  const node = piece.node;
  if (piece.still) return [];
  if (piece.host) return [fade(node, piece)];
  if (!piece.free) return [node.animate(surface(piece), timing)];
  return [node.animate(fall(piece, index), timing), fade(node, piece)];
}

// The light a piece gives as it lands: a halo round a stage mark, orange text along its letters, a flash on a
// control's face.
function light(piece: Piece, index: number, layer: HTMLElement): Animation[] {
  const small = piece.rect.width <= 28 && piece.rect.height <= 28;
  if (piece.kind === "light" || (piece.kind === "beacon" && small)) return [halo(piece, index, layer)];
  if (piece.still) return [];
  if (piece.kind === "beacon") return [neon(piece.node, piece.start)];
  return piece.kind === "block" && piece.painted ? [flash(piece.node, piece.start)] : [];
}

function animate(piece: Piece, index: number, layers: Layers): Animation[] {
  if (piece.kind === "rule") return [border(piece), ...lines(piece, layers.marks)];
  return [...motions(piece, index), ...(piece.free ? scenery(piece, index, layers) : []), ...light(piece, index, layers.lights)];
}

// The page as a solid plinth in the board's own colour. It rises out of the table first; once the camera is
// overhead it is the page background, flush with everything on it.
function plinth(layer: HTMLElement, reach: number) {
  const width = screen().width;
  const node = el("entrance-plinth", { left: "0px", top: "0px", width: `${width}px`, height: `${reach}px` });
  const sheen = el("entrance-sheen");
  const rim = el("entrance-rim");
  node.append(sheen, rim, ...sides(width, reach, PLINTH, "var(--color-bg)"));
  layer.append(node);
  return [
    node.animate(ordered([
      { offset: 0, transform: lift(0, 0, -PLINTH - 30), easing: "cubic-bezier(0.2, 0, 0, 1)" },
      { offset: at(520), transform: lift(0, 0, 0) },
      { offset: 1, transform: lift(0, 0, 0) },
    ]), timing),
    node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 420, easing: "ease-out", fill: "backwards" }),
    ...[sheen, rim, ...node.querySelectorAll(".entrance-face")].map((part) => part.animate(SETTLE, timing)),
  ];
}

// The front itself: a standing sheet of light that runs down the model just ahead of where the pieces are landing.
function front(layer: HTMLElement, reach: number) {
  const band = el("entrance-front", { width: `${screen().width}px` });
  band.append(el("entrance-beam"), el("entrance-sheet"));
  layer.append(band);
  const y = (share: number) => `translate3d(0px, ${share * reach}px, 0px)`;
  const end = LANDS + T.front * 0.92;
  // The light fades on the band's own parts: fading the band would lay its standing sheet flat.
  const light: Keyframe[] = [{ offset: 0, opacity: 0 }, { offset: at(LANDS - 200), opacity: 0 }, { offset: at(LANDS - 40), opacity: 1 }, { offset: at(end), opacity: 1 }, { offset: at(end + 300), opacity: 0 }, { offset: 1, opacity: 0 }];
  return [
    band.animate(ordered([
      { offset: 0, transform: y(-0.04) },
      { offset: at(LANDS - 200), transform: y(-0.04) },
      { offset: at(LANDS - 40), transform: y(0) },
      { offset: at(end), transform: y(0.92), easing: "ease-out" },
      { offset: at(end + 300), transform: y(1.04) },
      { offset: 1, transform: y(1.04) },
    ]), timing),
    ...[...band.children].map((part) => part.animate(ordered(light), timing)),
  ];
}

// The camera, from wherever the reading left it, round to the model as it stands, then down onto the board.
// The camera leaves the reading at the pace it was moving, along its new way, so it never stops to turn.
const PACE_MS = 40;
function shots(from: Pose, next: Pose): Keyframe[] {
  const { width, height } = screen();
  const build = pose("build", width, height);
  const unit: Pose = { x: width, y: height, tilt: 90, turn: 90, scale: 1 };
  let along = 0;
  let length = 0;
  for (const key of ["x", "y", "tilt", "turn", "scale"] as const) {
    const way = (build[key] - from[key]) / unit[key];
    along += (way * (next[key] - from[key])) / unit[key];
    length += way * way;
  }
  const pace = length ? Math.min(2.5, Math.max(0, ((along / length) * T.stands) / PACE_MS)) : 0;
  return [
    { offset: 0, transform: lens(from, width, height), easing: `cubic-bezier(0.4, ${0.4 * pace}, 0.6, 1)` },
    { offset: at(T.stands), transform: lens(build, width, height), easing: "cubic-bezier(0.6, 0, 0.1, 1)" },
    { offset: at(T.land), transform: lens(pose("board", width, height), width, height) },
    { offset: 1, transform: lens(pose("board", width, height), width, height) },
  ];
}

// The reading head does not stop where the board opens: if it is reading, it finishes its pass, gathering speed,
// and runs out past the far end, reading the entries it had still to reach on its way. Returns the head's
// animations and when it reaches a point of the site, if it does.
const RIPPLE_MS = 360;
function finish(under: HTMLElement) {
  const head = under.querySelector<HTMLElement>(".entrance-head");
  const parts = [...under.querySelectorAll(".entrance-head > *")];
  const style = head && getComputedStyle(head);
  const light = parts[0] ? Number(getComputedStyle(parts[0]).opacity) : 0;
  const y = style ? new DOMMatrix(style.transform).m42 : 0;
  const [first, last] = style ? [parseFloat(style.getPropertyValue("--from")), parseFloat(style.getPropertyValue("--to"))] : [0, 0];
  const pass = parseFloat(style?.getPropertyValue("--sweep") ?? "");
  const off = (node: Element) => [node.animate([{ offset: 0, opacity: Number(getComputedStyle(node).opacity) }, { offset: at(260), opacity: 0 }, { offset: 1, opacity: 0 }], timing)];
  if (!head || light < 0.05 || !(y < last) || !(pass > 0)) return { animations: parts.flatMap(off), reading: false, reaches: (): number | null => null };
  const end = last + 80;
  const run = Math.min(560, Math.max(240, (end - y) / 3.2));
  // It leaves at the speed it was reading, and speeds up from there.
  const pace = (((last - first) / pass) * run) / (end - y);
  const curve = [0.4, 0.4 * pace, 0.8, 0.7] as const;
  const ease = bezier(...curve);
  const move = (to: number) => `translate3d(0px, ${to}px, 0px)`;
  const glow: Keyframe[] = [{ offset: 0, opacity: light }, { offset: at(80), opacity: 1 }, { offset: at(run * 0.6), opacity: 1, easing: "ease-in" }, { offset: at(run), opacity: 0 }, { offset: 1, opacity: 0 }];
  const animations = [head.animate([{ offset: 0, transform: move(y), easing: `cubic-bezier(${curve.join(", ")})` }, { offset: at(run), transform: move(end) }, { offset: 1, transform: move(end) }], timing), ...parts.map((part) => part.animate(ordered(glow), timing))];
  const reaches = (top: number): number | null => {
    if (top <= y) return null;
    let [low, high] = [0, 1];
    for (let round = 0; round < 20; round += 1) {
      const mid = (low + high) / 2;
      if (ease(mid) < (top - y) / (end - y)) low = mid;
      else high = mid;
    }
    return low * run;
  };
  return { animations, reading: true, reaches };
}

// The scenery of the reading gives way: what was read flares once and goes under the plinth, what the head had
// still to read lights as it passes and follows, the site's lines and the table fade, and the shallow focus clears
// as the camera comes down.
function reading(stage: Stage): Animation[] {
  const { under, over } = stage;
  const settle = (node: Element | null | undefined, frames: Keyframe[]) => (node ? [node.animate(frames, timing)] : []);
  const head = finish(under);
  const all = [...under.querySelectorAll<HTMLElement>(".entrance-entry, .entrance-sparks")];
  const deepest = Math.max(1, ...all.map((entry) => entry.offsetTop));
  // Without a head reading, the flare runs down the ledger the way the head would have.
  const ripple = (top: number) => (head.reading ? 0 : RIPPLE_MS * (top / deepest));
  const entries = all.map((entry) => {
    const now = Number(getComputedStyle(entry).opacity);
    const passed = head.reaches(entry.offsetTop);
    const read = passed ?? ripple(entry.offsetTop);
    const flare = passed === null ? Math.max(now, 0.9) : 1;
    return entry.animate(ordered([{ offset: 0, opacity: now }, { offset: at(read), opacity: now }, { offset: at(read + 90), opacity: flare, easing: "ease-in" }, { offset: at(read + 480), opacity: 0 }, { offset: 1, opacity: 0 }]), timing);
  });
  // The page behind the scrollbar's gutter is the table's edge; it turns to the page's own colour with the table.
  const page = getComputedStyle(document.documentElement).getPropertyValue("--color-bg").trim();
  const gutter: Keyframe[] = [{ offset: 0, backgroundColor: "black" }, { offset: at(T.scaffold[0]), backgroundColor: "black", easing: "ease-in-out" }, { offset: at(T.scaffold[1]), backgroundColor: page }, { offset: 1, backgroundColor: page }];
  return [
    document.documentElement.animate(gutter, timing),
    ...entries,
    ...head.animations,
    ...settle(under.querySelector(".entrance-mark"), [{ offset: 0, opacity: 1 }, { offset: at(260), opacity: 1 }, { offset: at(620), opacity: 0 }, { offset: 1, opacity: 0 }]),
    ...settle(under.querySelector(".entrance-pulse"), [{ offset: 0, opacity: 1 }, { offset: at(T.stands), opacity: 1 }, { offset: at(T.stands + 400), opacity: 0 }, { offset: 1, opacity: 0 }]),
    ...settle(under.querySelector(".entrance-floor"), SETTLE),
    ...settle(under.querySelector(".entrance-plot"), SETTLE),
    ...settle(under.parentElement?.querySelector(".entrance-light"), SETTLE),
    ...settle(over.parentElement?.querySelector(".entrance-focus"), [{ offset: 0, opacity: 1 }, { offset: at(T.stands + 120), opacity: 1, easing: "ease-in" }, { offset: at(T.stands + 760), opacity: 0 }, { offset: 1, opacity: 0 }]),
  ];
}

type Saved = [CSSStyleDeclaration, string, string, string];

// The elements whose content stands off them while the model is built: every free piece's way up to its host.
function carriers(found: Found) {
  const hosts = new Set(found.hosts);
  const chain = new Set<Element>();
  for (const piece of found.pieces) {
    if (!piece.free || piece.kind === "rule") continue;
    for (let at = piece.node.parentElement; at && !chain.has(at); at = at.parentElement) {
      chain.add(at);
      if (hosts.has(at)) break;
    }
  }
  return chain;
}

// The rows the model takes in. Drawing one can move the ones below it, so each is placed after those above are drawn.
function drawWithin(root: HTMLElement, bottom: number) {
  for (const row of root.querySelectorAll<HTMLElement>("[data-undrawn]")) if (row.getBoundingClientRect().top <= bottom) drawn(row);
}

// Builds the model out of the board under `root` and returns the animations that play it. Restoring puts every
// style it set back and takes its scenery away; it is safe to call at any point.
export function construct(root: HTMLElement, stage: Stage): Build {
  const saved: Saved[] = [];
  const made: Element[] = [];
  const played: Animation[] = [];
  const set = (node: Element, name: string, value: string) => {
    const { style } = node as Styled;
    saved.push([style, name, style.getPropertyValue(name), style.getPropertyPriority(name)]);
    style.setProperty(name, value);
  };
  const restore = () => {
    played.forEach((animation) => animation.cancel());
    made.forEach((node) => node.remove());
    delete document.documentElement.dataset.staged;
    for (const [style, name, value, priority] of saved.reverse()) {
      if (value) style.setProperty(name, value, priority);
      else style.removeProperty(name);
    }
    saved.length = 0;
  };
  // The reading as it plays now, before the model adds its own.
  const scene = [stage.under, stage.over].flatMap((world) => world.parentElement?.getAnimations({ subtree: true }) ?? []);
  try {
    const { width, height } = screen();
    document.documentElement.dataset.staged = "";
    drawWithin(root, height * REACH);
    const found = decompose(root, youColour());
    const reach = Math.min(document.documentElement.scrollHeight, height * REACH);
    schedule(found.pieces, reach);
    for (const host of found.hosts) {
      const rect = host.getBoundingClientRect();
      set(host, "transform-style", "preserve-3d");
      set(host, "transform-origin", pivot(width, height, rect.left, rect.top));
    }
    for (const node of carriers(found)) set(node, "transform-style", "preserve-3d");
    for (const node of found.hide) set(node, "opacity", "0");
    for (const node of found.clear) set(node, "backdrop-filter", "none");
    const layer = (world: HTMLElement, name = "") => {
      const node = el(`entrance-layer ${name}`);
      world.append(node);
      made.push(node);
      return node;
    };
    const base = layer(stage.under);
    const layers = { shadows: layer(stage.under), marks: layer(stage.under), bodies: layer(stage.under), lights: layer(stage.over) };
    played.push(...plinth(base, reach), ...front(layer(stage.over), reach));
    found.pieces.forEach((piece, index) => played.push(...animate(piece, index, layers)));
    // Making the model takes a while, and the reading plays on screen meanwhile without waiting for it. So it
    // catches up first, and the model takes the reading over from where it is on screen: the camera's pose and
    // heading, the head and the entries.
    const taken = performance.now();
    const lag = taken - Number(document.timeline.currentTime ?? taken);
    for (const animation of scene) if (animation.currentTime !== null) animation.currentTime = Number(animation.currentTime) + lag;
    const [from, next] = [stage.now(), stage.now(PACE_MS)];
    played.push(...reading(stage));
    stage.under.getAnimations().forEach((animation) => animation.cancel());
    const camera = shots(from, next);
    for (const target of [...found.hosts, stage.under, stage.over]) played.push(target.animate(camera, timing));
    // It runs from that moment, however long its first frame then takes to show, so it only ever runs on from there.
    for (const animation of played) animation.startTime = taken;
    const geometry = found.pieces.filter((piece) => piece.node instanceof HTMLElement).map((piece) => [piece.node as HTMLElement, place(piece.node as HTMLElement)] as const);
    const moved = () => geometry.some(([node, was]) => !node.isConnected || place(node) !== was);
    return { animations: played, duration: T.total, moved, restore };
  } catch (error) {
    restore();
    throw error;
  }
}

// Where an element is laid out, ignoring how the model moves it.
function place(node: HTMLElement) {
  return `${node.offsetLeft},${node.offsetTop},${node.offsetWidth},${node.offsetHeight}`;
}

// The operator's orange, as the browser reports a colour, so pieces in it can be recognised.
function youColour() {
  const probe = document.createElement("span");
  probe.style.color = "var(--color-you)";
  document.body.append(probe);
  const found = colour(getComputedStyle(probe).color).rgb;
  probe.remove();
  return found;
}
