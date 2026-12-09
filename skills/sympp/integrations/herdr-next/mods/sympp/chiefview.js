// Start chief: opened from the topic header's sympp mark while the topic has no running chief. When
// the topic's last chief saved a session, it resumes that session without asking, or shows the chief
// when its agent still runs. Otherwise, or when that fails, one line that starts a chief: modelled on
// Herdr's Change anything (app.ask), an agent chip (the last one started comes first), a machine chip
// that starts on the factory's machine, and the line, whose text is added to the chief's brief. Enter
// starts the agent as a normal tab in the topic's own "<topic> chief" space on that machine, made once
// and reused. The space stays in its topic, unlisted: the topic's sympp mark leads there. A failure
// keeps the dialog and its text and says what failed.

import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, Button } from "gpui-base";
import { theme, props, closeOverlay, openOverlay, knownAgents, machines, spaces, terminals, panes, shared, setShared, exec, hc, home, layout, notify, run, settings } from "herdr";
import { chiefBrief, chiefArgv, chiefLabelArgs, chiefSpaceName, chiefTerminalName, factoryMachine, chiefCheckouts, chiefFolders, intoTopic, isChiefSpace, CHIEF_SPACES, chiefMenu,
  CHIEF_SESSIONS, canResume, chiefSession, machineOf, namedChief, resumeArgv, idleChiefNameHolder } from "./chief.js";
import { chiefEntries, deskOf } from "./levels.js";

const W = 560;
const H = 46;
// The last agents each machine reported, shown at once while knownAgents() asks again.
const KNOWN = "sympp.chief.agents";
// The agent last started as a chief.
const LAST = "sympp.chief.agent";
// Each topic's chiefs as its mark shows them (main.js keeps it).
const CHIEFS = "sympp.chiefs";
// A resumed agent counts as started once it has run this long; one that ends sooner failed.
const SETTLE = 3000;
const SETTLE_WAIT = 20000;
// Herdr can start a terminal and still report failure, as when its machine's disk is slow to save.
const MAY_HAVE_STARTED = /may already have completed|no reply from core/;

// A Herdr command through the app's own CLI, which says what it made or why it couldn't.
async function app(command, args) {
  const result = await exec("herdr-app", ["do", command, JSON.stringify(args)]);
  let out = null;
  try { out = JSON.parse(result.stdout); } catch {}
  if (result.code !== 0 || !out?.terminal) throw new Error(out?.error || result.stderr.trim() || "Herdr didn't say why");
  return out;
}

// The Herdr machine the factory at the endpoint runs on, or undefined while unknown.
async function factoryOf(endpoint) {
  let list = [];
  try { list = JSON.parse((await hc(["machine", "ls", "--json"])).stdout).machines.filter((m) => !m.temporary); } catch {}
  const ssh = async (target) => (await exec("ssh", ["-G", target])).stdout.match(/^hostname\s+(.+)$/mi)?.[1].trim();
  return factoryMachine(endpoint, list, ssh).catch(() => undefined);
}

function launchChief(command, args, terminalName) {
  return app(command, { ...args, terminal_name: terminalName }).catch((error) => {
    // Both refusals happen before creating a terminal, so retrying cannot create a second one.
    const message = String(error?.message ?? error);
    const unsupported = `${command}: unknown argument(s): terminal_name;`;
    const taken = `cannot start a terminal: terminal.run: a live terminal is already named "${terminalName}"`;
    if (message.startsWith(unsupported) || message.startsWith(taken)) return app(command, args);
    throw error;
  });
}

// A foreground shell can still have a job running in the background.
async function shellHasNoChildren(holder, machine) {
  const { pid } = holder;
  if (pid == null) return true;
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const options = { on: machine, timeout: 3000 };
  const executable = holder.foreground?.name || holder.argv?.[0] || "";
  if (/\.exe$/i.test(executable)) {
    const check = `if (Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${pid}' -ErrorAction Stop) { exit 1 }`;
    const result = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", check], options).catch(() => null);
    return result?.code === 0;
  }
  const result = await exec("pgrep", ["-P", String(pid)], options).catch(() => null);
  return result?.code === 1;
}

async function releaseChiefName(machine, terminalName, topicName, topic) {
  const findHolder = () => idleChiefNameHolder(terminals(), machine, terminalName, topicName, shared(CHIEF_SESSIONS)?.[topic]);
  const holder = findHolder();
  if (!holder || !(await shellHasNoChildren(holder, machine))) return false;
  const current = findHolder();
  if (current?.address !== holder.address || current.pid !== holder.pid) return false;
  // Kill by address and wait for Core to finish. A terminal may already have exited.
  await hc(["kill", holder.address]).catch(() => {});
  return true;
}

// Herdr's first sentence says what failed; the rest is advice for scripts.
const reason = (error) => String(error?.message ?? error).split(/(?<=\.)\s/)[0];

// A label's space or tab id as the app names it: with its machine.
const onMachine = (id, machine) => (id && machine ? `${machine}/${id}` : id || null);

// Switches to a chief's tab, or peeks at it when it has none.
function showChief(terminal) {
  if (!panes().some((p) => p.terminal === terminal)) return run("terminal.peek", { terminal });
  if (find(layout(), "desk-views")) run("layout.select", { stack: "desk-views", child: "desk-workspace" });
  run("pane.focus", { terminal });
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export class ChiefStart {
  constructor(own, endpoint, factoryRoot, cx) {
    this.topic = own.topic;
    this.name = typeof own.name === "string" && own.name ? own.name : "Topic";
    this.phase = "ask";
    this.picking = null;
    this.error = null;
    this.agents = {};
    // The last agent shows at once; checking what's installed takes a moment.
    const last = shared(LAST);
    this.agent = last?.run ? last : null;
    this.machine = null;
    // The factory's machine is still being looked up; until then, or a pick, nothing starts.
    this.finding = true;
    this.factoryRoot = factoryRoot;
    this.input = InputState.new({ placeholder: `Start ${this.name} chief…` });
    this.input.on("submit", (_e, cx) => this.start(cx));
    this.handle = cx.focus_handle();
    const sessions = shared(CHIEF_SESSIONS) ?? {};
    const previous = own.fresh ? null : sessions[this.topic];
    if (!own.fresh) {
      const desk = deskOf(shared("desk.topics"), []);
      const terminal = chiefEntries(desk, sessions, terminals()).find(({ topic }) => topic.id === this.topic)?.terminal;
      if (terminal) {
        this.phase = "resuming";
        const stray = this.strayed(terminal);
        if (!stray) {
          showChief(terminal.address);
          this.close();
          return;
        }
        cx.spawn(async (cx) => {
          await this.house(terminal.address, stray, cx);
          showChief(terminal.address);
          this.close();
        });
        return;
      }
      // While the last chief's machine is out of reach its terminals aren't listed, so it may still run
      // there: nothing starts until Herdr sees that machine again.
      const away = machineOf(previous?.terminal ?? "");
      if (away && machines().find((m) => m.name === away)?.layout !== "ready") {
        notify({ title: `Can't reach ${away}`, body: `The ${this.name} chief may still be running there, so nothing new was started. Try again once ${away} reconnects.`, level: "warning" });
        this.close();
        return;
      }
      // A chief still runs under the topic's chief name: it becomes the topic's chief again.
      const named = namedChief(terminals(), chiefTerminalName(this.name), this.name, this.topic, sessions, shared("desk.topics")?.groups);
      if (named) {
        this.phase = "resuming";
        cx.spawn(async (cx) => {
          await this.adopt(named, cx);
          showChief(named.address);
          this.close();
        });
        return;
      }
    }
    // The mark's click: a plain shell as the chief terminal. Resume chief asks for the last conversation.
    if (!own.fresh && !own.resume) {
      this.phase = "resuming";
      this.shell(previous, endpoint, cx);
      return;
    }
    const target = previous?.resume ?? previous;
    if (canResume(target)) this.resume(target, cx);
    else {
      this.input.focus();
      cx.timer.after(600, () => this.input.focus());
    }
    this.load(null, cx);
    cx.spawn(async (cx) => {
      const machine = await factoryOf(endpoint);
      // Picked meanwhile: keep it.
      if (machine && !this.picked) { this.machine = machine; this.load(machine, cx); }
      this.factory = machine;
      this.finding = false;
      cx.notify();
    });
  }

  // Each machine's agents: the last answer at once, then a fresh one.
  load(machine, cx) {
    const where = machine ?? "";
    if (!this.agents[where]) this.agents[where] = { list: shared(KNOWN)?.[where] ?? null };
    this.choose();
    cx.spawn(async (cx) => {
      try {
        const list = await knownAgents({ on: machine });
        this.agents[where] = { list };
        setShared(KNOWN, { ...shared(KNOWN), [where]: list });
      } catch {
        this.agents[where] = { list: this.agents[where].list, failed: true };
      }
      this.choose();
      cx.notify();
    });
  }

  installed() {
    return (this.agents[this.machine ?? ""]?.list ?? []).filter((a) => a.installed);
  }

  // Keeps the chosen agent where this machine has it, else the last one started, else its first.
  choose() {
    const list = this.installed();
    if (!this.agents[this.machine ?? ""]?.list) return;
    const key = this.agent?.key ?? shared(LAST)?.key;
    this.agent = list.find((a) => a.key === key) ?? list[0] ?? null;
  }

  // Enter starts only once the machine is settled and has the chosen agent installed.
  ready() {
    return (!this.finding || this.picked) && Boolean(this.agent) && this.installed().some((a) => a.key === this.agent.key);
  }

  close() {
    closeOverlay(props().overlay);
  }

  pick(kind, cx) {
    if (this.phase !== "ask") return;
    this.picking = this.picking === kind ? null : kind;
    this.input.focus();
    cx.notify();
  }

  // The topic's spaces, without its chief spaces, and the chief space it has on the machine, if any.
  where(machine) {
    const topic = shared("desk.topics")?.groups?.find((g) => g.id === this.topic) ?? { id: this.topic, name: this.name, spaces: [] };
    const all = spaces(), mine = all.filter((s) => (topic.spaces ?? []).includes(s.id)), made = shared(CHIEF_SPACES);
    const own = mine.find((s) => isChiefSpace(s, topic, made) && (s.machine ?? null) === machine);
    return { all, own, topicSpaces: mine.filter((s) => !isChiefSpace(s, topic, made)) };
  }

  // Starts the chief as the "chief" tab in the topic's chief space on the machine, made once and
  // reused, and records its terminal as the topic's latest chief.
  async place(machine, folder, argv, record, cx) {
    const terminalName = chiefTerminalName(this.name);
    const released = await releaseChiefName(machine, terminalName, this.name, this.topic);
    let { own } = this.where(machine);
    const holders = () => terminals().filter((t) => t.state === "live" && t.name === terminalName && machineOf(t.address) === machine);
    const before = new Set(holders().map((t) => t.address));
    const launch = (space) => {
      const target = space ? { space: space.id, name: "chief" }
        : { name: chiefSpaceName(this.name), tab: "chief", machine: machine ?? "" };
      return launchChief(space ? "tab.new" : "space.new", { ...target, argv, ...(folder ? { folder } : {}) }, terminalName)
        .catch(async (error) => {
          // A started chief holds the chief name; Herdr shows it in the space its labels name.
          if (MAY_HAVE_STARTED.test(error.message)) {
            for (let waited = 0; waited <= SETTLE_WAIT; waited += 500) {
              const term = holders().find((t) => !before.has(t.address));
              if (term) return { terminal: term.address, space: onMachine(term.labels?.["herdr.space"], machine) };
              await cx.sleep(500);
            }
          }
          throw error;
        });
    };
    const made = await launch(own).catch((error) => {
      // Closing the only pane can remove the chief space before Herdr adds the new tab.
      if (released && own && error.message === `no space ${JSON.stringify(own.id)}`) {
        own = null;
        return launch(null);
      }
      throw error;
    });
    await this.claim(made.terminal, own?.id ?? made.space, record, cx);
    return made;
  }

  // Makes a running terminal the topic's chief: labelled, recorded, in the topic's chief space
  // (space, when given) and reached from the topic's mark.
  async claim(terminal, space, record, cx) {
    await this.label(terminal, cx);
    const { agent, session, cwd, pid, native, shell, resume } = record;
    // An agent launch counts as running until its agent shows; a plain shell is idle at once.
    setShared(CHIEF_SESSIONS, { ...shared(CHIEF_SESSIONS), [this.topic]: { terminal, agent, session, cwd,
      ...(pid != null ? { pid } : shell ? {} : { started: Date.now() }), ...(native ? { native } : {}), ...(resume ? { resume } : {}) } });
    // It is the topic's chief from now on: the mark leads to it before its agent starts.
    setShared(CHIEFS, { ...shared(CHIEFS), [this.topic]: [{ domain: this.name, terminal, ...(shell ? { idle: true } : {}) }] });
    // A desk shows its spaces' tabs in its workspace view.
    if (find(layout(), "desk-views")) run("layout.select", { stack: "desk-views", child: "desk-workspace" });
    if (space) await this.house(terminal, space, cx);
  }

  // Makes the space the topic's chief space: in the topic, recorded, and named when it holds only
  // the chief.
  async house(terminal, space, cx) {
    const group = shared("desk.topics")?.groups?.find((g) => g.id === this.topic);
    const next = group && !(group.spaces ?? []).includes(space) && intoTopic(shared("desk.topics"), this.topic, space);
    if (next) setShared("desk.topics", next);
    setShared(CHIEF_SPACES, { ...shared(CHIEF_SPACES), [space]: this.topic });
    await this.nameSpace(terminal, space, cx);
  }

  // Its labels make it the topic's chief for sympp. Without them it still runs, unattributed, so a
  // failure is retried and then said. Herdr applies labels before saving them; a slow save fails
  // the call after the labels hold.
  async label(terminal, cx) {
    const holds = (labels) => labels?.["sympp.role"] === "chief" && labels["sympp.domain"] === this.name;
    let failure = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await cx.sleep(1000);
      const result = await hc(chiefLabelArgs(terminal, this.name)).catch((error) => ({ code: -1, stderr: String(error?.message ?? error) }));
      if (result.code === 0) return;
      const now = await hc(["get", terminal, "--json"]).then((r) => (r.code === 0 ? JSON.parse(r.stdout) : null)).catch(() => null);
      if (holds(now?.labels)) return;
      failure = result.stderr?.trim() || result.stdout?.trim() || "hc label failed";
    }
    notify({ title: `Couldn't label the ${this.name} chief`, body: reason(failure), level: "warning" });
  }

  // A chief space that Herdr made from a started terminal's labels has no names: it gets the ones
  // Start chief gives, when it holds only the chief.
  async nameSpace(terminal, space, cx) {
    for (let waited = 0; waited <= SETTLE_WAIT; waited += 500) {
      const pane = panes().find((p) => p.terminal === terminal);
      const found = pane && spaces().find((s) => s.id === space);
      const tab = found?.tabs.find((t) => t.id === pane.tab);
      if (tab) {
        if (!found.named && found.tabs.length === 1 && tab.panes === 1) run("space.rename", { id: space, name: chiefSpaceName(this.name) });
        if (!tab.named) run("tab.rename", { id: tab.id, name: "chief" });
        return;
      }
      await cx.sleep(500);
    }
  }

  // A chief started or restored outside Start chief can sit alone in a space in no topic: the id of
  // that space, which opening the mark makes the topic's chief space, or null.
  strayed(term) {
    const id = onMachine(term.labels?.["herdr.space"], machineOf(term.address));
    const space = spaces().find((s) => s.id === id);
    const sorted = (shared("desk.topics")?.groups ?? []).some((g) => (g.spaces ?? []).includes(id));
    const alone = space?.tabs.length === 1 && space.tabs[0].panes === 1;
    return alone && !sorted && shared(CHIEF_SPACES)?.[id] !== this.topic ? id : null;
  }

  // Takes back a chief that runs under the chief name; its space becomes the topic's chief space
  // when it holds only the chief.
  async adopt(term, cx) {
    const machine = machineOf(term.address);
    const id = onMachine(term.labels?.["herdr.space"], machine);
    const topic = shared("desk.topics")?.groups?.find((g) => g.id === this.topic) ?? { id: this.topic, name: this.name };
    const space = spaces().find((s) => s.id === id);
    const alone = space && (isChiefSpace(space, topic, shared(CHIEF_SPACES)) || (space.tabs.length === 1 && space.tabs[0].panes === 1));
    const last = shared(CHIEF_SESSIONS)?.[this.topic];
    const record = chiefSession(term, last?.terminal === term.address ? last : null) ?? { agent: last?.agent, session: null, cwd: term.cwd ?? "" };
    await this.claim(term.address, alone ? id : null, record, cx);
  }

  start(cx) {
    const agent = this.agent;
    if (this.phase !== "ask" || !this.ready()) return;
    this.phase = "starting";
    this.picking = null;
    this.error = null;
    cx.notify();
    const machine = this.machine, text = this.input.value();
    cx.spawn(async (cx) => {
      try {
        const folder = await this.folderOn(machine, cx);
        await this.place(machine, folder, chiefArgv(agent, chiefBrief(this.name, text)), { agent: agent.key, session: null, cwd: folder }, cx);
        setShared(LAST, { key: agent.key, name: agent.name, icon: agent.icon, tint: agent.tint, run: agent.run });
        this.close();
      } catch (error) {
        this.phase = "ask";
        this.error = `Couldn't start the chief: ${reason(error)}`;
        this.input.focus();
        cx.notify();
      }
    });
  }

  // The folder a chief starts in on the machine: a checkout the topic works in, else the factory's.
  async folderOn(machine, cx) {
    const { all, topicSpaces } = this.where(machine);
    const topicIds = new Set(topicSpaces.map((s) => s.id));
    const relevantMachines = new Set([machine, ...topicSpaces.map((s) => s.machine ?? null)]);
    const checkoutSpaces = all.filter((s) => relevantMachines.has(s.machine ?? null));
    const timeout = 4;
    const checkouts = await chiefCheckouts(checkoutSpaces, panes(), (cwd, on) =>
      exec("git", ["rev-parse", "--show-toplevel"], { cwd, on, timeout }).then((r) => r.code === 0 ? r.stdout.trim() : null, () => null),
    () => cx.sleep(timeout * 1000));
    const topicCheckouts = checkouts.filter((s) => topicIds.has(s.id));
    const factory = this.finding ? null : { machine: this.factory, root: await this.factoryRoot() };
    for (const candidate of chiefFolders(topicCheckouts, checkouts, machine, factory)) {
      // The folder is there when a program can start in it.
      if (await exec("git", ["--version"], { cwd: candidate, on: machine }).then((r) => r.code === 0, () => false)) return candidate;
    }
    // Else the machine's home, said outright: left out, Herdr would start in the focused pane's folder.
    return machine ? await exec("pwd", [], { on: machine }).then((r) => (r.code === 0 ? r.stdout.trim() : ""), () => "") : home();
  }

  // With no chief terminal, the topic's chief space gets a plain shell as its chief terminal, where
  // the person starts the agent they want: on the last chief's machine and folder, else the factory's.
  shell(previous, endpoint, cx) {
    cx.spawn(async (cx) => {
      try {
        this.factory = (await factoryOf(endpoint)) ?? null;
        this.finding = false;
        const machine = previous?.terminal ? machineOf(previous.terminal) : this.factory;
        // The folder is there when a program can start in it; a removed one falls back like Start chief.
        const kept = previous?.cwd && await exec("git", ["--version"], { cwd: previous.cwd, on: machine }).then((r) => r.code === 0, () => false);
        const folder = kept ? previous.cwd : await this.folderOn(machine, cx);
        // The last conversation stays resumable, apart from the shell, until an agent started there
        // replaces the record.
        const resume = previous?.resume ?? (canResume(previous) ? previous : undefined);
        const made = await this.place(machine, folder, undefined, { agent: null, session: null, cwd: folder, shell: true, resume }, cx);
        showChief(made.terminal);
      } catch (error) {
        notify({ title: `Couldn't open the ${this.name} chief space`, body: reason(error), level: "warning" });
      }
      this.close();
    });
  }

  // Resumes the topic's last chief session in its own folder, in place of its finished tab. Shows
  // nothing unless it fails; then the dialog opens with the reason.
  resume(last, cx) {
    this.phase = "resuming";
    cx.spawn(async (cx) => {
      let made = null;
      try {
        const machine = machineOf(last.terminal);
        const agent = (await knownAgents({ on: machine })).find((a) => a.key === last.agent && a.installed);
        if (!agent) throw new Error(`${last.agent} isn't installed on ${machine ?? "this computer"}.`);
        made = await this.place(machine, last.cwd, resumeArgv(agent, last, this.name), { agent: last.agent, session: last.session, cwd: last.cwd }, cx);
        if (!(await this.settled(made.terminal, last.agent, cx))) throw new Error("it ended right away.");
        // Close only the finished chief's tab, when it contains just that terminal.
        const pane = panes().find((p) => p.terminal === last.terminal);
        if (pane && this.where(machine).own?.tabs.some((t) => t.id === pane.tab && t.panes === 1) &&
            !terminals().some((t) => t.address === last.terminal && t.state === "live")) {
          run("tab.close", { id: pane.tab, confirmed: true });
        }
        this.close();
      } catch (error) {
        // A failed resume leaves no tab behind, and the topic its previous chief.
        if (made) {
          const tab = panes().find((p) => p.terminal === made.terminal)?.tab;
          if (tab) run("tab.close", { id: tab, confirmed: true });
          // Without a tab yet, it would keep the chief name, unrecorded.
          else await hc(["kill", made.terminal]).catch(() => {});
          const sessions = shared(CHIEF_SESSIONS);
          if (sessions?.[this.topic]?.terminal === made.terminal) setShared(CHIEF_SESSIONS, { ...sessions, [this.topic]: last });
        }
        this.phase = "ask";
        this.error = `Couldn't resume the chief: ${reason(error)}`;
        this.input.focus();
        cx.notify();
      }
    });
  }

  // Whether the agent took over its terminal and kept running there for a moment.
  async settled(terminal, key, cx) {
    let since = null;
    for (let waited = 0; waited <= SETTLE_WAIT; waited += 500) {
      const term = terminals().find((k) => k.address === terminal);
      if (term && term.state !== "live") return false;
      if (term?.program?.key === key) {
        since ??= waited;
        if (waited - since >= SETTLE) return true;
      } else if (since !== null) return false;
      await cx.sleep(500);
    }
    return false;
  }

  agentIcon(a, size) {
    const t = theme();
    if (!a) return div().size(size);
    return a.tint ? svg(a.icon).size(size).text_color(t.foreground) : image(a.icon).size(size);
  }

  chip(id, kind, children) {
    const t = theme();
    return h_flex().id(id).flex_none().h(26).px(5).gap(4).items_center().rounded(5).cursor_pointer()
      .when(this.picking === kind, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.pick(kind, cx))
      .children(children)
      .when(this.phase === "ask", (el) => el.child(svg("mods/workspace-chrome/chevron-down.svg").size(11).text_color(t.dim)));
  }

  choices() {
    const names = machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name);
    return [null, ...names, ...(this.machine && !names.includes(this.machine) ? [this.machine] : [])];
  }

  list(top, x) {
    const t = theme();
    const row = (id, selected, children, choose) => h_flex().id(id).flex_none().h(30).px(8).gap(10).items_center().rounded(6).cursor_pointer()
      .when(selected, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { choose(cx); this.picking = null; this.error = null; this.input.focus(); cx.notify(); })
      .children(children);
    const rows = this.picking === "agent"
      ? this.installed().map((a) => row(`chief-agent-${a.key}`, a.key === this.agent?.key, [this.agentIcon(a, 14), div().child(a.name)], () => { this.agent = a; }))
      : this.choices().map((m) => row(`chief-machine-${m ?? "local"}`, m === this.machine, [this.machineIcon(m, 14), div().child(m ?? "This computer")],
        (cx) => { this.picked = true; this.machine = m; this.load(m, cx); }));
    return v_flex().id("chief-list").absolute().left(x).top(top).w(240).max_h(Math.max(38, this.size.height - top - 16)).overflow_y_scroll().p(4)
      .rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_lg().text_size(12.8).text_color(t.foreground)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .children(rows);
  }

  machineIcon(machine, size) {
    return svg(`mods/workspace-chrome/${machine ? "server" : "monitor"}.svg`).size(size).text_color(theme().muted);
  }

  render() {
    if (this.phase === "resuming") return div().id("chief-start");
    const t = theme();
    const z = settings().zoom ?? 1;
    this.size = this.measured && { width: this.measured.width / z, height: this.measured.height / z };
    const w = this.size && Math.min(W, this.size.width - 32);
    const x = this.size && (this.size.width - w) / 2, y = this.size && Math.round(this.size.height * 0.4 - H / 2);
    const known = this.agents[this.machine ?? ""];
    const none = known?.list ? !this.installed().length : Boolean(known?.failed);
    const box = this.size && div().id("chief-box").absolute().left(x).top(y).w(w).h(H)
      .flex().items_center().rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_lg().overflow_hidden()
      .font_family(settings().font_family).text_size(13).text_color(t.foreground)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(h_flex().id("chief-line").flex_1().h_full().pl(9).pr(14).gap(6).items_center()
        .child(this.chip("chief-agent", "agent", [this.agentIcon(this.agent, 16)]))
        .child(this.chip("chief-machine", "machine", [this.machineIcon(this.machine, 13),
          div().text_size(12).text_color(t.muted).child(this.finding && !this.picked ? "" : this.machine ?? "This computer")]))
        .child(div().flex_none().pl(2).text_color(t.dim).child("❯"))
        .when(this.phase === "ask", (el) => el.child(none
          ? div().flex_1().text_color(t.dim).child(known.list ? "No agents installed" : "Couldn't check agents")
          : Input.new(this.input).flex_1().h_full().text_size(13).text_color(t.foreground)))
        .when(this.phase === "starting", (el) => el
          .child(svg("mods/workspace-chrome/spinner.svg").size(13).flex_none().text_color(t.working).spin(900))
          .child(div().flex_1().min_w(0).truncate().text_color(t.working).child(`Starting ${this.name} chief…`))));
    const below = this.size && y + H + 6;
    const error = this.size && this.error && !this.picking && div().id("chief-error").absolute().left(x).top(below).w(w).px(14)
      .text_size(12).text_color(t.blocked).child(this.error);
    const list = this.size && this.picking && this.list(below, this.picking === "agent" ? x + 9 : x + 56);
    return div().id("chief-start").track_focus(this.handle).size_full().relative()
      .on_size_change((size, cx) => { this.measured = size; cx.notify(); })
      // A press beside the box closes it (and never drags the window).
      .on_mouse_down("left", (_e, cx) => {
        cx.stop_propagation();
        if (this.picking) { this.picking = null; cx.notify(); }
        else if (this.phase === "ask") this.close();
      })
      .on_key_down((e, cx) => {
        // Tab picks the next agent (shift: the one before).
        const list = this.installed();
        if (e.key === "tab" && this.phase === "ask" && list.length > 1) {
          cx.stop_propagation();
          const i = list.findIndex((a) => a.key === this.agent?.key);
          this.agent = list[(i + (e.modifiers.shift ? -1 : 1) + list.length) % list.length];
          cx.notify();
          return;
        }
        if (e.key !== "escape") return;
        cx.stop_propagation();
        if (this.picking) { this.picking = null; cx.notify(); }
        else if (this.phase === "ask") this.close();
      })
      .child(div().absolute().inset_0().bg("#000000").opacity(0.35))
      .when(Boolean(box), (el) => el.child(box))
      .when(Boolean(error), (el) => el.child(error))
      .when(Boolean(list), (el) => el.child(list));
  }
}

const MENU_ICONS = { space: "terminal", composition: "layers", resume: "clock", start: "plus" };

// The topic mark's right-click menu (props.terminal: its running chief), drawn like the desk's context
// menus. Add to composition opens the desk's own composition menu for the chief, as the mark's
// right-click did before.
export class ChiefMenu {
  constructor(own, cx) {
    this.topic = own.topic;
    this.name = typeof own.name === "string" && own.name ? own.name : "Topic";
    this.terminal = typeof own.terminal === "string" && own.terminal ? own.terminal : null;
    this.at = 0;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  items() {
    return chiefMenu(this.terminal, terminals(), panes(), shared(CHIEF_SESSIONS)?.[this.topic]);
  }

  choose(item) {
    if (!item) return;
    closeOverlay(props().overlay);
    if (item.action === "space") showChief(this.terminal);
    else if (item.action === "resume") {
      openOverlay({ mod: "sympp", kind: "window", frame: "none", width: 1, height: 1, props: { role: "chief", topic: this.topic, name: this.name, resume: true } });
    }
    else if (item.action === "composition") {
      openOverlay({ mod: "desk-compositions", kind: "popup", width: 524, frame: "none", props: { role: "context-menu", tab: "agent", target: { terminal: this.terminal } } });
    } else {
      openOverlay({ mod: "sympp", kind: "window", frame: "none", width: 1, height: 1, props: { role: "chief", topic: this.topic, name: this.name, fresh: true } });
    }
  }

  render() {
    const t = theme(), list = this.items();
    this.at = Math.min(this.at, list.length - 1);
    return v_flex().id("chief-menu").track_focus(this.handle).w_full().min_h(0).p(5).rounded(8).border(1).border_color(t.border)
      .bg(t.popover).text_size(12.8).text_color(t.foreground).role("menu")
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(list[this.at]);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(list.map((item, i) => v_flex().id(`chief-menu-${item.action}-hover`)
        .on_hover((on, cx) => { if (on && this.at !== i) { this.at = i; cx.notify(); } })
        .child(Button.new(`chief-menu-${item.action}`).flex().w_full().h(31).px(8).gap(9).rounded(6).items_center().role("menu_item")
          .bg(i === this.at ? t.selected : t.popover).hover((s) => s.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => { cx.stop_propagation(); this.choose(item); })
          .child(svg(`mods/workspace-chrome/${MENU_ICONS[item.action]}.svg`).size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().child(item.label)))));
  }
}
