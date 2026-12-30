import { Check, ChevronRight } from "lucide-react";
import { memo } from "react";

import { GoalActions, GoalRefusal } from "./actions";
import { areaLabel } from "./areas";
import { GoalOwner, lanesOf, UnresolvedLine } from "./board";
import { useAt } from "./clock";
import { deployAt, type Goal, type GoalView } from "./model";
import { Presence } from "./motion";
import { Deploy, deployLabel, Fold, OrgIcon, Pip } from "./parts";
import { Brief, DotStrip, GoalPackages, GoalTitle, NeedsYouFlag, PhaseBadge, phaseStates, reportFor, useGoalLevel, usePhaseControl, type PhaseState } from "./report";
import { Reveal } from "./reveal";
import { SinceChip } from "./since";
import { same } from "./steady";

// Direction 3: a goal the orchestrator grouped becomes a route of its phases. Ungrouped goals stay a plain line of dots.
export function Phases({ at, views }: { at: number; views: GoalView[] }) {
  const lanes = lanesOf(views, at);

  return (
    <div className="mx-auto max-w-[1280px]">
      <div className="divide-y divide-line border-y border-line">
        <Presence items={lanes.main} keyOf={(view) => view.goal.id}>
          {({ item, key, ref }) => <Row key={key} ref={ref} view={item} />}
        </Presence>
      </div>
    </div>
  );
}

const Row = memo(GoalRoute, same);

function GoalRoute({ ref, view }: { ref: (node: HTMLElement | null) => void; view: GoalView }) {
  const report = reportFor(view);
  const { level, showAll, toggle } = useGoalLevel(report.verdict, view.goal.id);
  const control = usePhaseControl(view.goal.id);
  const phases = phaseStates(view);
  const listed = (state: PhaseState) => level === "full" || (level === "now" && state.status === "active");
  // A box always answers a click: it opens its phase, widening the goal first when the phase is not listed yet.
  const pick = (state: PhaseState) => {
    if (listed(state)) return control.toggle(state);
    showAll();
    control.open(state);
  };

  return (
    <section ref={ref} className="py-5" data-goal={view.goal.id} data-undrawn>
      <div className="flex items-center">
        <Fold className="-ml-1 mr-2" label={view.goal.title} open={level !== "closed"} onToggle={toggle} />
        {/* A click anywhere on the title line folds too; keyboards use the chevron. */}
        <span className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-3" onClick={toggle}>
          <OrgIcon org={view.goal.org} />
          <span className="-ml-1 shrink-0 text-[11px] font-semibold uppercase tracking-[0.14em] text-faint">{areaLabel(view.goal.area.slice(-1))}</span>
          <span className="min-w-0 flex-1 truncate font-semibold">
            <GoalTitle goal={view.goal} />
          </span>
          <SinceChip goalId={view.goal.id} />
          <NeedsYouFlag view={view} />
          <PhaseBadge view={view} />
        </span>
        <GoalOwner className="ml-3" view={view} />
        <GoalActions goal={view.goal} phase={view.phase} />
      </div>
      <GoalRefusal className="pl-7 pt-1" goalId={view.goal.id} />
      <Brief className="mt-1 pl-7 text-sm text-dim" report={report} />
      <UnresolvedLine className="ml-7 mt-2" view={view} />
      <div className="pl-7">
        {phases.length > 0 ? (
          <Route goal={view.goal} isOpen={(state) => listed(state) && control.isOpen(state)} phases={phases} onPick={pick} />
        ) : (
          <div className="mt-3 flex items-center gap-3">
            <DotStrip view={view} />
            <Deploy goal={view.goal} />
          </div>
        )}
        <Reveal className="pt-3" show={level !== "closed"}>
          <GoalPackages control={control} level={level === "full" ? "full" : "now"} view={view} onFull={showAll} />
        </Reveal>
      </div>
    </section>
  );
}

// The route is always visible. Its boxes open and close the same phases as the list underneath.
function Route({ goal, isOpen, onPick, phases }: { goal: Goal; isOpen: (state: PhaseState) => boolean; onPick: (state: PhaseState) => void; phases: PhaseState[] }) {
  const steps = deployAt(goal, useAt());

  return (
    <ol className="mt-3 flex items-stretch gap-1">
      {phases.map((state) => (
        <PhaseBox key={state.phase.id} state={state} open={isOpen(state)} onToggle={() => onPick(state)} />
      ))}
      {steps.map((step) => {
        const label = deployLabel(step);
        return (
          <li key={step.env} className={`flex w-20 shrink-0 items-center justify-center rounded border border-dashed border-line px-1 text-center font-mono text-xs ${label.tone || "text-faint"}`}>
            {label.text}
          </li>
        );
      })}
    </ol>
  );
}

const BOX: Record<PhaseState["status"], string> = {
  done: "border-merge/30 text-dim",
  active: "border-ink/60 bg-panel text-ink",
  waiting: "border-line text-dim",
  upcoming: "border-dashed border-line text-faint",
};

function PhaseBox({ onToggle, open, state }: { onToggle: () => void; open: boolean; state: PhaseState }) {
  const total = state.live.length + state.queued.length + state.done.length;
  const empty = total === 0;

  return (
    <li className="min-w-0 flex-1">
      <button className={`flex h-full w-full flex-col gap-1.5 rounded border px-3 py-2 text-left ${empty ? "cursor-default" : "hover:border-ink/60"} ${BOX[state.status]} ${open ? "ring-1 ring-ink/40" : ""}`} disabled={empty} type="button" onClick={onToggle}>
        <span className="flex items-center gap-1.5 text-xs font-medium">
          {state.status === "done" ? <Check className="size-3.5 shrink-0 text-merge" /> : <ChevronRight className={`size-3.5 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />}
          <span className="truncate">{state.phase.title}</span>
        </span>
        <span className="flex flex-wrap gap-0.5">
          {[
            ...state.done.map((pkg) => <Pip key={pkg.id} stage="ended" />),
            ...state.live.map((entry) => <Pip key={entry.pkg.id} stage={entry.stage} failed={entry.failed} />),
            ...state.queued.map((pkg) => <Pip key={pkg.id} stage="planned" />),
          ]}
        </span>
        <span className="font-mono text-[11px] text-dim">{phaseCaption(state, total)}</span>
      </button>
    </li>
  );
}

function phaseCaption(state: PhaseState, total: number) {
  if (state.status === "upcoming") return "not sliced yet";
  if (state.status === "done") return `ended · ${total}`;
  if (state.status === "waiting") return `up next · 0/${state.queued.length}`;
  return `${state.live.length} moving · ${state.done.length}/${total}`;
}
