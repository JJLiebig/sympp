// The entrance's camera. The page is turned and tilted about the middle of the screen and seen through one
// perspective from the eye; each shot is framed by projecting the part of the page it shows and fitting that to
// the screen. The board and the scenery round it are separate elements, so each carries the same camera.

export type Pose = { x: number; y: number; tilt: number; turn: number; scale: number };
export type Shot = "survey" | "build" | "board";

export const PERSPECTIVE = 2400;
// Where the eye sits, as a share of the screen: a little above the middle, looking down onto the table.
export const EYE = { x: 0.5, y: 0.34 };
// How far down the board the model reaches, in screen heights.
export const REACH = 2;

// The screen the camera frames: the page's own width, without its scrollbar.
export function screen() {
  return { width: document.documentElement.clientWidth, height: window.innerHeight };
}

export function camera({ x, y, tilt, turn, scale }: Pose) {
  return `translate3d(${x}px, ${y}px, 0px) rotateX(${tilt}deg) rotateZ(${turn}deg) scale3d(${scale}, ${scale}, ${scale})`;
}

// The camera as one transform, for an element whose transform origin is the middle of the screen: turned about
// that middle, then seen in perspective from the eye. Every shot has the same functions, so shots blend smoothly.
export function lens(pose: Pose, width: number, height: number) {
  const x = width * (EYE.x - 0.5);
  const y = height * (EYE.y - 0.5);
  return `translate3d(${x}px, ${y}px, 0px) perspective(${PERSPECTIVE}px) translate3d(${-x}px, ${-y}px, 0px) ${camera(pose)}`;
}

// The transform origin that puts the middle of the screen under the camera for an element at `left`, `top`.
export function pivot(width: number, height: number, left = 0, top = 0) {
  return `${width / 2 - left}px ${height / 2 - top}px`;
}

export function between(from: Pose, to: Pose, share: number): Pose {
  const mix = (a: number, b: number) => a + (b - a) * share;
  return { x: mix(from.x, to.x), y: mix(from.y, to.y), tilt: mix(from.tilt, to.tilt), turn: mix(from.turn, to.turn), scale: mix(from.scale, to.scale) };
}

// A CSS cubic-bezier easing, so the pose part-way through an animation is known without reading a matrix back.
export function bezier(x1: number, y1: number, x2: number, y2: number) {
  const along = (a: number, b: number, t: number) => ((1 - 3 * b + 3 * a) * t + (3 * b - 6 * a)) * t * t + 3 * a * t;
  return (x: number) => {
    if (x <= 0 || x >= 1) return Math.min(1, Math.max(0, x));
    let low = 0;
    let high = 1;
    for (let round = 0; round < 24; round += 1) {
      const mid = (low + high) / 2;
      if (along(x1, x2, mid) < x) low = mid;
      else high = mid;
    }
    return along(y1, y2, (low + high) / 2);
  };
}

// What each shot shows and from where: the model at an angle, like a model on a table, framed on its head so the
// rest of it runs out of the picture towards the viewer. The board is the page itself.
function framing(shot: Exclude<Shot, "board">, narrow: boolean) {
  return {
    survey: { tilt: 56, turn: narrow ? -14 : -26, reach: narrow ? 1.15 : 1.8, fill: 0.8 },
    build: { tilt: 50, turn: narrow ? -10 : -19, reach: narrow ? 1.05 : 1.6, fill: 0.86 },
  }[shot];
}

function project(pose: Pose, width: number, height: number, x: number, y: number) {
  const matrix = new DOMMatrix().translate(width / 2, height / 2).multiply(new DOMMatrix(camera(pose))).translate(-width / 2, -height / 2);
  const point = matrix.transformPoint(new DOMPoint(x, y, 0));
  const eye = { x: width * EYE.x, y: height * EYE.y };
  const depth = PERSPECTIVE / (PERSPECTIVE - point.z);
  return { x: eye.x + (point.x - eye.x) * depth, y: eye.y + (point.y - eye.y) * depth };
}

// Scales and moves the shot until the part of the board it shows fills its share of the screen, centred.
export function pose(shot: Shot, width: number, height: number): Pose {
  if (shot === "board") return { x: 0, y: 0, tilt: 0, turn: 0, scale: 1 };
  const { tilt, turn, reach, fill } = framing(shot, width < 640);
  let current: Pose = { x: 0, y: 0, tilt, turn, scale: 0.5 };
  for (let round = 0; round < 10; round += 1) {
    const corners = [[0, 0], [width, 0], [0, height * reach], [width, height * reach]].map(([x, y]) => project(current, width, height, x, y));
    const xs = corners.map((corner) => corner.x);
    const ys = corners.map((corner) => corner.y);
    const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const grow = Math.min((width * fill) / (right - left), (height * fill) / (bottom - top));
    current = {
      ...current,
      scale: current.scale * Math.sqrt(grow),
      x: current.x + (width / 2 - (left + right) / 2) * 0.8,
      // A little low of centre, so what floats above the head of the model stays in the picture.
      y: current.y + (height * 0.54 - (top + bottom) / 2) * 0.8,
    };
  }
  return current;
}
