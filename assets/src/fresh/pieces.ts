// What the board is made of, as the entrance sees it: the surfaces that stand on the page, the rows of content
// that land on them, and the stage marks that light up. The board is read where it lies, exactly as laid out,
// and nothing here changes it.

import { REACH } from "./camera";

export type Kind = "rule" | "slab" | "block" | "light" | "beacon";
export type Styled = Element & ElementCSSInlineStyle;
export type Piece = {
  node: Styled;
  kind: Kind;
  rect: DOMRect;
  parent: Piece | null;
  // The height of the surface it sits on, and how far above that it stands while the model is built.
  base: number;
  lift: number;
  // Whether it can leave the surface it sits on: something that clips or fades its content flattens what is in it.
  free: boolean;
  // A piece that carries the camera only fades in; one the board already moves itself is left alone but for its light.
  host: boolean;
  still: boolean;
  fixed: boolean;
  start: number;
  opacity: string;
  tint: string;
  edges: string[];
  painted: boolean;
};
// How tall each kind stands while the model is built. Text lies on whatever surface it belongs to.
export const THICK: Record<Kind, number> = { rule: 0, slab: 12, block: 0, light: 12, beacon: 0 };
// A control that paints its own face stands this proud of its surface.
export const KEY = 8;
// Fixed and sticky bars float above the page while it is built, as they do above the content when it scrolls.
const FLOAT = 36;
// A line of content no taller than this lands as one piece, with its stage marks set into it.
const ROW = 40;
const WHOLE = new Set(["INPUT", "TEXTAREA", "SELECT", "BUTTON", "IMG", "svg", "LABEL", "A", "SUMMARY", "VIDEO", "CANVAS"]);
export const SIDES = ["Top", "Right", "Bottom", "Left"] as const;

type Color = { alpha: number; chroma: number; rgb: string };

// Reads a computed colour, whichever syntax the browser serialised it in, for how opaque and how vivid it is.
export function colour(value: string): Color {
  const numbers = (value.match(/-?[\d.]+(e-?\d+)?%?/g) ?? []).map((part) => (part.endsWith("%") ? Number.parseFloat(part) / 100 : Number(part)));
  const alpha = value.includes("/") ? numbers[3] ?? 1 : 1;
  if (value.startsWith("rgb")) return rgbColour(numbers);
  if (value.startsWith("color(srgb")) return rgbColour([...numbers.slice(0, 3).map((part) => part * 255), alpha]);
  if (value.startsWith("oklab")) return { alpha, chroma: Math.hypot(numbers[1] ?? 0, numbers[2] ?? 0) * 2.5, rgb: value };
  if (value.startsWith("oklch")) return { alpha, chroma: (numbers[1] ?? 0) * 2.5, rgb: value };
  return { alpha: 0, chroma: 0, rgb: value };
}

function rgbColour([r = 0, g = 0, b = 0, a = 1]: number[]): Color {
  return { alpha: a, chroma: (Math.max(r, g, b) - Math.min(r, g, b)) / 255, rgb: `rgb(${Math.round(r)} ${Math.round(g)} ${Math.round(b)})` };
}

function edged(style: CSSStyleDeclaration, side: (typeof SIDES)[number]) {
  return Number.parseFloat(style[`border${side}Width`]) > 0 && colour(style[`border${side}Color`]).alpha > 0;
}

export function paints(style: CSSStyleDeclaration) {
  return colour(style.backgroundColor).alpha > 0 || SIDES.some((side) => edged(style, side)) || style.boxShadow !== "none" || style.backgroundImage !== "none";
}

function ownText(node: Element) {
  return [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent?.trim());
}

// A piece is taken whole when it holds text of its own, flows inline content, is a control, or is small.
function whole(node: Element, style: CSSStyleDeclaration, rect: DOMRect) {
  if (WHOLE.has(node.tagName) || node.children.length === 0 || ownText(node)) return true;
  if (rect.width <= 24 && rect.height <= 24) return true;
  return style.display.startsWith("inline") && style.display !== "inline-flex" && style.display !== "inline-grid"
    ? true
    : [...node.children].some((child) => getComputedStyle(child).display === "inline");
}

function vividOf(node: Element, style: CSSStyleDeclaration) {
  const fill = colour(style.backgroundColor);
  const edge = colour(style.borderTopColor);
  const ink = colour(style.color);
  if (fill.alpha > 0.5 && fill.chroma > 0.16) return fill;
  if (Number.parseFloat(style.borderTopWidth) > 0 && edge.chroma > 0.16) return edge;
  return node.tagName === "svg" && ink.chroma > 0.16 ? ink : null;
}

// What kind of piece a whole element makes: a light is a small vivid mark, a beacon anything in the operator's orange.
function kindOf(node: Element, style: CSSStyleDeclaration, rect: DOMRect, you: string): { kind: Kind; tint: string } {
  const fill = colour(style.backgroundColor);
  const ink = colour(style.color);
  if ([fill.rgb, ink.rgb].includes(you) && (fill.rgb === you || ink.alpha > 0.9)) return { kind: "beacon", tint: you };
  const vivid = rect.width <= 16 && rect.height <= 16 ? vividOf(node, style) : null;
  if (vivid) return { kind: "light", tint: vivid.rgb };
  return { kind: "block", tint: fill.alpha > 0.1 ? style.backgroundColor : "" };
}

function seen(style: CSSStyleDeclaration) {
  return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0;
}

function inView(rect: DOMRect) {
  return rect.width >= 1 && rect.height >= 1 && rect.bottom >= 0 && rect.left <= window.innerWidth && rect.right >= 0;
}

// What makes the browser draw an element's content flat into it, so nothing inside can stand off it.
function flattens(style: CSSStyleDeclaration) {
  return [
    style.overflowX !== "visible" || style.overflowY !== "visible",
    style.opacity !== "1",
    style.filter !== "none",
    style.clipPath !== "none",
    style.maskImage !== "none",
    style.mixBlendMode !== "normal",
    style.isolation === "isolate",
    /paint|strict|content/.test(style.contain),
  ].some(Boolean);
}

// Skips what is in a row that is not drawn (draw.ts): such a row keeps in it whatever it holds.
function undrawn({ parentNode }: Node) {
  return parentNode instanceof HTMLElement && "undrawn" in parentNode.dataset ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
}

// Anything placed out of flow is placed against the nearest element that holds it. Turning an element between the
// two into 3D would make it the holder and move what it holds, so those elements are left as they are.
function held(root: HTMLElement, bottom: number) {
  const fixed = new Set<Element>();
  const nodes = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, undrawn);
  for (let node = nodes.nextNode() as Element | null; node; node = nodes.nextNode() as Element | null) {
    const { position } = getComputedStyle(node);
    if (position !== "absolute" && position !== "fixed") continue;
    const rect = node.getBoundingClientRect();
    if (rect.width * rect.height <= 4 || rect.top > bottom || !node.checkVisibility()) continue;
    const holder = position === "fixed" ? root : holderOf(node, root);
    for (let at = node.parentElement; at && at !== holder && at !== root; at = at.parentElement) fixed.add(at);
  }
  return fixed;
}

function holderOf(node: Element, root: HTMLElement) {
  for (let at = node.parentElement; at && at !== root; at = at.parentElement) {
    const style = getComputedStyle(at);
    if (style.position !== "static" || style.transform !== "none") return at;
  }
  return root;
}

// The outermost elements that can carry the camera. A wrapper that cannot (it holds a fixed bar) must not paint,
// or the camera would leave part of the board behind.
function hostsOf(root: HTMLElement, fixed: Set<Element>) {
  const found: Element[] = [];
  const visit = (node: Element) => {
    const style = getComputedStyle(node);
    if (style.display === "none") return;
    if (!fixed.has(node) && style.display !== "contents") return void found.push(node);
    if (paints(style) || ownText(node)) throw new Error("The board's frame cannot be carried by the camera.");
    [...node.children].forEach(visit);
  };
  [...root.children].forEach(visit);
  return found;
}

type At = { parent: Piece | null; base: number; free: boolean; row: boolean };
export type Found = { pieces: Piece[]; hosts: Element[]; hide: Styled[]; clear: Styled[] };

function liftOf(kind: Kind, style: CSSStyleDeclaration, rect: DOMRect, painted: boolean) {
  const floats = style.position === "fixed" || style.position === "sticky" ? FLOAT : 0;
  const small = rect.width <= 16 && rect.height <= 16;
  return floats + THICK[kind] + (kind === "block" && painted ? KEY : 0) + (kind === "beacon" && small ? THICK.light : 0);
}

type Role = { host: boolean; still: boolean };

function pieceOf(node: Styled, style: CSSStyleDeclaration, rect: DOMRect, at: At, role: Role, kind: Kind, tint: string): Piece {
  const free = at.free && !role.host && !role.still;
  const painted = paints(style);
  return {
    node,
    kind,
    rect,
    parent: at.parent,
    base: at.base,
    lift: free ? liftOf(kind, style, rect, painted) : 0,
    free,
    ...role,
    fixed: style.position === "fixed",
    start: 0,
    opacity: style.opacity,
    tint,
    edges: SIDES.map((side) => (edged(style, side) ? style[`border${side}Color`] : "")),
    painted,
  };
}

// What an element makes: a whole piece (nothing inside it is taken apart), a shell that its content stands on, a
// row of content that lands as one, or nothing of its own. Inside a row only its painted controls and stage marks
// are pieces of their own; its text lands with it.
function classify(node: Styled, style: CSSStyleDeclaration, rect: DOMRect, at: At, host: boolean, you: string): { piece: Piece | null; leaf: boolean } {
  const still = style.transform !== "none" || node.getAnimations().length > 0;
  const make = (kind: Kind, tint: string) => pieceOf(node, style, rect, at, { host, still }, kind, tint);
  if (whole(node, style, rect)) {
    const { kind, tint } = kindOf(node, style, rect, you);
    const lit = kind === "light" || kind === "beacon";
    const wanted = lit || (!still && (!at.row || paints(style)));
    return { piece: wanted ? make(kind, tint) : null, leaf: true };
  }
  return { piece: still ? null : shellOf(node, style, rect, at, make), leaf: false };
}

function shellOf(node: Element, style: CSSStyleDeclaration, rect: DOMRect, at: At, make: (kind: Kind, tint: string) => Piece) {
  if (paints(style)) {
    const slab = colour(style.backgroundColor).alpha >= 0.1;
    return make(slab ? "slab" : "rule", slab ? style.backgroundColor : "");
  }
  return !at.row && rect.height <= ROW && node.textContent?.trim() ? make("block", "") : null;
}

// The board's pieces from the top of the screen down to what the camera can reach, outermost first, so a piece is
// always placed after what it sits on.
export function decompose(root: HTMLElement, you: string): Found {
  const bottom = window.innerHeight * REACH;
  const fixed = held(root, bottom);
  const hosts = hostsOf(root, fixed);
  const found: Found = { pieces: [], hosts, hide: [], clear: [] };
  const walk = (node: Element, at: At): void => {
    const style = getComputedStyle(node);
    if (!seen(style) || !node.checkVisibility()) return;
    if (style.display === "contents") return [...node.children].forEach((child) => walk(child, at));
    const rect = node.getBoundingClientRect();
    if (rect.top > bottom) return void found.hide.push(node as Styled);
    if (inView(rect)) visit(node as Styled, style, rect, at);
  };
  const visit = (node: Styled, style: CSSStyleDeclaration, rect: DOMRect, at: At) => {
    // A frosted bar blurs what scrolls under it; at the top of the page nothing does, and the blur would flatten it.
    if (style.backdropFilter !== "none") found.clear.push(node);
    const { piece, leaf } = classify(node, style, rect, at, hosts.includes(node), you);
    if (piece) found.pieces.push(piece);
    if (leaf) return;
    const free = at.free && !fixed.has(node) && !flattens(style);
    const next = { parent: piece ?? at.parent, base: piece ? piece.base + piece.lift : at.base, free, row: at.row || piece?.kind === "block" };
    [...node.children].forEach((child) => walk(child, next));
  };
  for (const host of hosts) walk(host, { parent: null, base: 0, free: true, row: false });
  return found;
}
