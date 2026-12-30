// Pure UI studio logic: one UI package's tab, its worker terminal beside a preview. No GPUI or Herdr
// imports; main.js runs these against Herdr and studioview.js draws the studio's own pane.

import { jobSpace } from "./job.js";

// Open studios by Herdr tab: { [tab id]: { job, pkg } }.
export const STUDIOS = "sympp.studios";
// The tab marks the patched desk-tabs bar shows (sympp chrome 2): [{ tab, icon, iconDark?, label }].
export const TAB_MARKS = "workspace.tab_marks";
export const MARK = { icon: "mods/sympp/glyph-ui.svg", iconDark: "mods/sympp/glyph-ui-dark.svg", label: "sympp UI studio" };

// UI work: the package title names UI as a word ("UI studio tab", "Token UI"), or its worker has
// published a preview. Both are readable today without a package kind for UI.
export function isUiWork(pkg, previewUrl = null) {
  return /\bUIs?\b/.test(pkg?.title ?? "") || Boolean(previewUrl);
}

// The web preview a worker published on its own terminal (sympp.preview_url), when it is an http(s)
// address. Display-only: shown only while the factory sees that worker live.
export function previewUrlOf(terminal) {
  const url = terminal?.labels?.["sympp.preview_url"];
  if (typeof url !== "string") return null;
  const value = url.trim();
  return value.length <= 2048 && /^https?:\/\/[^\s/?#]+(?:[/?#]\S*)?$/i.test(value) ? value : null;
}

// Whether a job view offers the package a studio: unfinished UI work, by its title or by a preview its
// worker published. `here` turns the factory's address for the worker into Herdr's.
export function uiPackage(pkg, terminalList, here = (address) => address) {
  if (pkg.stage === "ended") return false;
  const address = pkg.owner ? here(pkg.owner.address) : null;
  const url = address ? previewUrlOf((terminalList ?? []).find((k) => k.address === address)) : null;
  return isUiWork(pkg, url);
}

// The package's worker for its studio: the terminal the factory sees working on it, while Herdr runs
// it. "none" until the factory sees a worker; "gone" once it stops.
export function studioWorker(pkg, terminalList, here = (address) => address) {
  if (!pkg.owner) return { state: "none" };
  const address = here(pkg.owner.address);
  const terminal = pkg.owner.liveness === "live" ? (terminalList ?? []).find((k) => k.address === address && k.state === "live") : null;
  if (!terminal) return { state: "gone" };
  return { state: "live", address };
}

// A tab named after the package in the job's local space; the copy's connection props carry over.
export function studioTabArgs(given, job, pkg, spaceList) {
  const { role: _role, job: _job, studio: _studio, ...rest } = given ?? {};
  const space = jobSpace(job, spaceList);
  return { name: tabName(pkg.title), ...(space ? { space: space.id } : {}), mod: "sympp", props: { ...rest, studio: { job: job.id, pkg: pkg.id } } };
}

export function tabName(title) {
  const text = String(title ?? "UI studio");
  return text.length > 32 ? `${text.slice(0, 31)}…` : text;
}

// Registered studios whose tabs are still open.
export function openStudios(registry, openTabs) {
  const open = new Set(openTabs);
  return Object.fromEntries(Object.entries(registry && typeof registry === "object" ? registry : {})
    .filter(([tab, entry]) => open.has(tab) && entry && typeof entry.pkg === "string"));
}

// The open studio tab for a package, other than `except`.
export function studioTabFor(registry, openTabs, pkgId, except = null) {
  return Object.entries(openStudios(registry, openTabs)).find(([tab, entry]) => entry.pkg === pkgId && tab !== except)?.[0] ?? null;
}

// Where the worker's terminal is relative to the studio's own pane, and the next step that puts it
// beside the studio: "keep" gives a paneless terminal a pane here, "elsewhere" means another tab
// shows it (moving it is the person's call), "swap" puts it on the left once, null when placed.
export function placement(paneList, tab, pane, address, swapped) {
  const at = (paneList ?? []).find((p) => p.terminal === address);
  if (!at) return { step: "keep" };
  if (at.tab !== tab) return { step: "elsewhere", pane: at.pane, tab: at.tab };
  const order = paneList.filter((p) => p.tab === tab).map((p) => p.pane);
  if (!swapped && order.indexOf(at.pane) > order.indexOf(pane)) return { step: "swap", pane: at.pane };
  return { step: null, pane: at.pane };
}
