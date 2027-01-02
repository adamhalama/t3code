import { belongsInWorking } from "@t3tools/client-runtime/state/thread-list";
import {
  useMoveRunningPersonalToWorking,
  useMoveRunningPlannersToWorking,
} from "../../hooks/useMoveRunningPlannersToWorking";
import { useClientSettings } from "../../hooks/useSettings";
import { useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  captainBinding,
  handOffCaptain,
  representsCaptain,
  captainRoster,
  PILOT_OFF,
  type CaptainPilot,
} from "@t3tools/contracts/threadTags";
import {
  captainWorkLabel,
  settledPlannerTitle,
  captainPlacement,
  MISSING_VIEW,
  QUIET_VIEW,
} from "@t3tools/client-runtime/state/captainPlacement";
import { useHiddenThreadKeys, useProjects, useVisibleThreadShells } from "~/state/entities";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { useEnvironmentScope } from "../../state/session";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function CaptainSettings() {
  const gt = useGT();
  const { scope, targets } = useSettingsScope();
  const target =
    targets.length === 1 && (scope.kind === "environment" || scope.kind === "all")
      ? targets[0]
      : undefined;
  return (
    <SettingsSection
      id="captain-management"
      title={gt`Captain management`}
      description={gt`Try the rules on one machine. Groups organize threads and never grant ownership.`}
    >
      {target && target.settings.captainPilot ? (
        <CaptainControls key={target.environmentId} environment={target.environmentId} />
      ) : (
        <SettingsRow title={gt`Select one connected machine with captain support.`} />
      )}
    </SettingsSection>
  );
}

function CaptainControls({ environment }: { environment: EnvironmentId }) {
  const gt = useGT();
  const p = useScopedSettings((s) => s.captainPilot) ?? PILOT_OFF;
  const m = useMessages();
  const monitor = useScopedSettings((s) => s.captainMonitor);
  const writable = useEnvironmentScope(environment, AuthAccessWriteScope);
  const settled = useScopedSettings((s) => s.settledCaptains);
  const summaries = new Map(settled?.map((row) => [row.captain, row]));
  const update = useUpdateScopedSettings();
  const set = (change: Partial<CaptainPilot>) => update({ captainPilot: { ...p, ...change } });
  const [handoff, chooseHandoff] = useState<{ from: string; to: string }>();
  const [name, setName] = useState("");
  const [id, select] = useState("");
  const projects = useProjects().filter((t) => t.environmentId === environment);
  const auditProjects = projects.filter((project) => !project.archivedAt && !project.isScratch);
  const auditProject = auditProjects.find((project) => project.id === monitor?.auditProject);
  const hidden = useHiddenThreadKeys();
  const threads = useVisibleThreadShells().filter(
    (t) =>
      t.environmentId === environment &&
      !t.archivedAt &&
      !t.deletedAt &&
      !t.source.lineage.parentThreadId &&
      !t.source.delegatedFrom,
  );
  const options = threads.filter(
    (t) =>
      !t.settledAt &&
      !t.source.captainId &&
      !t.source.linkedCaptain &&
      !p.roster.some((c) => representsCaptain(c, t.id)),
  );
  const picked = options.find((t) => t.id === id);
  const valid =
    /^[a-z0-9][a-z0-9_-]{0,47}$/.test(name) &&
    !p.roster.some((c) => c.name === name || c.predecessors?.some((prior) => prior.name === name));
  const [moveRunningPersonalToWorking] = useMoveRunningPersonalToWorking();
  const [moveRunningPlannersToWorking] = useMoveRunningPlannersToWorking();
  const workingShelfEnabled = useClientSettings(
    (s) => s.sidebarWorkingShelfEnabled && !s.boringSidebarEnabled,
  );
  const preview = threads.flatMap((t) => {
    const binding = captainBinding(p, t.source);
    const linked = t.source.linkedCaptain;
    if (t.settledAt) return [];
    const healthy =
      binding &&
      threads.some(
        (c) =>
          c.id === binding.captain &&
          c.projectId === binding.project &&
          !c.settledAt &&
          c.source.status !== "failed",
      );
    if (!linked && !healthy && !p.focus && t.source.createdBy !== "user") return [];
    const followUp = p.followUps?.find(
      (item) => item.thread === t.id && item.run === t.source.latestRunId,
    )?.action;
    const candidate = {
      ...t,
      followUp,
      isCaptain: t.id === binding?.captain,
      explicitReview: !!p.explicitReview,
      captainView:
        linked?.name ??
        (binding && healthy
          ? binding.name
          : binding || t.source.captainId || t.source.tags?.some((tag) => tag.startsWith("owner:"))
            ? MISSING_VIEW
            : QUIET_VIEW),
    };
    const placement = captainPlacement(candidate);
    return [
      {
        ...placement,
        followUp,
        run: t.source.latestRunId,
        planner: t.id === binding?.captain,
        id: t.id,
        title: t.title,
        pinned: !!t.pinnedAt,
        snoozed: !!t.snoozedUntil,
        working:
          workingShelfEnabled &&
          belongsInWorking(candidate, {
            moveRunningPersonalToWorking,
            moveRunningPlannersToWorking,
          }),
        running: !!t.source.activeRunId,
        finished: !!t.source.captainId && captainRoster(t.source.tags ?? []).finished,
      },
    ];
  });
  const active = p.mode === "active";
  const settings = [
    [
      "automatic",
      gt`Automatic captains`,
      gt`Register a planner on its first $planner or /planner message or when it launches a worker. Existing ownership stays in place when turned off.`,
    ],
    [
      "explicitReview",
      gt`Only explicit PR requests`,
      gt`A PR link alone stays quiet. Captains can request review, testing or a merge. When off, open non-draft PRs appear on workers. Planner links never request review by themselves.`,
    ],
    [
      "focus",
      gt`Fold quiet unassigned threads`,
      gt`Fold unassigned agent work. Threads you started stay visible. This does not assign ownership or settle anything.`,
    ],
    [
      "focusLinked",
      gt`Fold quiet linked threads`,
      gt`With quiet folding on, also fold chats from linked machines without active captain routing. This only changes your view on this computer.`,
    ],
    [
      "mailbox",
      gt`Peer mailbox`,
      gt`Captains pull questions and replies at their own pace. Agent sends to a registered captain are blocked.`,
    ],
    [
      "reminders",
      gt`Idle reminders`,
      gt`After a minute of stable idle time, queue one generic prompt for unattended mail. Three attempts per item at most.`,
    ],
    [
      "sidebar",
      gt`Attention sidebar`,
      gt`Keep planners visible above the work they manage. To fold running planners, go to General → Sidebar.`,
    ],
    [
      "settlement",
      gt`Automatic settlement`,
      gt`Only completed small builds and explorations with sealed evidence and owner sign-off. Turning this off leaves existing settlements in place.`,
    ],
  ] as const;
  return (
    <>
      <SettingsRow
        serverScoped
        title={gt`Mode`}
        description={gt`Off pauses automation and restores the normal list. Observe previews the roster without delivering mail, hiding work or settling threads.`}
        control={
          <select
            className="rounded-md border bg-background px-2 py-1 text-sm"
            aria-label={gt`Captain mode`}
            value={p.mode}
            onChange={(e) => set({ mode: e.target.value as CaptainPilot["mode"] })}
          >
            <option value="off">{gt`Off`}</option>
            <option value="observe">{gt`Observe`}</option>
            <option value="active" disabled={!p.roster.length && !p.automatic}>{gt`Active`}</option>
          </select>
        }
      />
      <SettingsRow
        title={gt`Registered captains`}
        description={gt`Use a unique lowercase name. Names stay tied to one thread even after removal. Edit the roster while off or observing.`}
      >
        <div className="mt-2 flex flex-col gap-2 text-sm">
          {p.roster.map((c) => {
            const summary = active && p.mailbox ? summaries.get(c.captain) : undefined;
            const warning = summary && captainWorkLabel(summary, m);
            if (summary && !warning) return null;
            const title = summary
              ? settledPlannerTitle(summary, environment, hidden)
              : threads.find((t) => t.id === c.captain)?.title;
            const choices = active
              ? p.roster.filter(
                  (r) =>
                    r.project === c.project &&
                    r !== c &&
                    !summaries.has(r.captain) &&
                    threads.some(
                      (t) =>
                        t.id === r.captain &&
                        t.projectId === r.project &&
                        !t.settledAt &&
                        !t.source.linkOrigin &&
                        !t.source.captainId &&
                        !t.source.linkedCaptain &&
                        !t.source.lineage.workflowStep &&
                        t.source.status !== "failed",
                    ),
                )
              : [];
            const selected =
              handoff?.from === c.captain
                ? choices.find((r) => r.captain === handoff.to)
                : undefined;
            return (
              <div key={c.captain} className="flex flex-wrap items-center gap-3">
                <strong>{c.name}</strong>
                {c.predecessors?.length ? (
                  <span className="max-h-20 max-w-full overflow-y-auto wrap-anywhere text-muted-foreground">
                    <T>
                      Inherits <Var>{c.predecessors.map((old) => old.name).join(", ")}</Var>
                    </T>
                  </span>
                ) : null}
                {c.automatic && <span>{gt`Automatic`}</span>}
                <span className="truncate">{title || gt`Unavailable`}</span>
                {warning && (
                  <span className="basis-full text-warning-foreground">
                    {gt`Settled`} · {warning}.{" "}
                    {title && gt`Hand off or reopen the planner to finish this work.`}
                  </span>
                )}
                {choices.length > 0 && (
                  <div className="flex min-w-0 flex-wrap items-center gap-1">
                    <select
                      aria-label={gt`Successor for ${c.name}`}
                      className="max-w-full rounded border bg-background px-1 text-xs"
                      value={selected?.captain ?? ""}
                      onChange={(event) =>
                        chooseHandoff({ from: c.captain, to: event.target.value })
                      }
                    >
                      <option value="">{gt`Hand off to…`}</option>
                      {choices.map((r) => (
                        <option key={r.captain} value={r.captain}>
                          {r.name}
                        </option>
                      ))}
                    </select>
                    {selected && (
                      <Button
                        size="sm"
                        onClick={() => {
                          const next = handOffCaptain(p, c.captain, selected.captain);
                          if (next) set({ roster: next.roster });
                          chooseHandoff(undefined);
                        }}
                      >{gt`Transfer workers and mail`}</Button>
                    )}
                  </div>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  className="ms-auto"
                  disabled={active || !!c.predecessors?.length}
                  onClick={() => set({ roster: p.roster.filter((r) => r !== c) })}
                >{gt`Remove`}</Button>
              </div>
            );
          })}
          {!active && (
            <div className="flex flex-wrap gap-2">
              <input
                aria-label={gt`Captain name`}
                placeholder={gt`Captain name`}
                className="w-32 rounded-md border px-2"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <select
                className="min-w-0 flex-1 truncate rounded-md border bg-background px-2"
                aria-label={gt`Planner thread`}
                value={id}
                onChange={(e) => select(e.target.value)}
              >
                <option value="">{gt`Choose a thread`}</option>
                {options.map((t) => (
                  <option key={t.id} value={t.id}>
                    {projects.find((q) => q.id === t.projectId)?.title ?? t.projectId} · {t.title} ·{" "}
                    {t.id.slice(-6)}
                  </option>
                ))}
              </select>
              <Button
                size="sm"
                disabled={!valid || !picked}
                onClick={() => {
                  if (valid && picked) {
                    set({
                      roster: [
                        ...p.roster,
                        { name, captain: picked.id, project: picked.projectId },
                      ],
                    });
                    select("");
                    setName("");
                  }
                }}
              >{gt`Register`}</Button>
            </div>
          )}
        </div>
      </SettingsRow>
      {p.mode !== "off" && (
        <SettingsRow
          title={gt`Roster preview`}
          description={gt`Set a follow-up to keep a result in Needs you until its next turn. Automatic restores the usual rules. Questions, approvals and failures stay visible.`}
        >
          <div className="mt-1 text-sm">
            <T>
              <Var>{preview.filter((t) => t.section === "managed" && t.planner).length}</Var>{" "}
              planners ·{" "}
              <Var>{preview.filter((t) => t.section === "managed" && !t.planner).length}</Var>{" "}
              managed · <Var>{preview.filter((t) => t.section === "unassigned").length}</Var>{" "}
              unassigned ·{" "}
              <Var>
                {preview.filter((t) => t.section === "attention" || t.section === "inspect").length}
              </Var>{" "}
              to inspect · <Var>{preview.filter((t) => t.finished).length}</Var> signed off
            </T>
          </div>
          <details className="mt-2 text-sm">
            <summary className="cursor-pointer">{gt`See placement reasons`}</summary>
            <div className="mt-2 max-h-64 overflow-auto">
              {preview.map((row) => (
                <div key={row.id} className="flex items-center justify-between gap-3 border-t py-1">
                  <span className="min-w-0 break-words">{row.title}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {row.pinned
                      ? gt`Pinned`
                      : row.snoozed
                        ? gt`Snoozed`
                        : row.section === "attention"
                          ? gt`Needs you`
                          : row.working
                            ? gt`Working`
                            : row.section === "inspect"
                              ? gt`Inspect`
                              : row.section === "personal"
                                ? gt({ context: "sidebar section" })`Your threads`
                                : row.planner
                                  ? gt`Planners`
                                  : row.section === "unassigned"
                                    ? gt({ context: "sidebar section" })`Unassigned`
                                    : gt({ context: "sidebar section" })`Agent-managed`}
                    {row.section === "unassigned" ? null : <> · {row.reason}</>}
                  </span>
                  {row.run && !row.running && (
                    <select
                      className="rounded border bg-background px-1 text-xs"
                      aria-label={gt`Follow-up for ${row.title}`}
                      value={row.followUp ?? ""}
                      onChange={(event) => {
                        const action = event.target.value as
                          | NonNullable<CaptainPilot["followUps"]>[number]["action"]
                          | "";
                        const rest = (p.followUps ?? []).filter((f) => f.thread !== row.id);
                        set({
                          followUps:
                            action && row.run
                              ? [...rest, { thread: row.id, run: row.run, action }]
                              : rest,
                        });
                      }}
                    >
                      <option value="">{gt`Automatic`}</option>
                      <option value="Test">{gt`Test`}</option>
                      <option value="Review">{gt`Review`}</option>
                      <option value="Decide">{gt`Decide`}</option>
                      <option value="Merge">{gt`Merge`}</option>
                      <option value="Unblock">{gt`Unblock`}</option>
                    </select>
                  )}
                </div>
              ))}
            </div>
          </details>
        </SettingsRow>
      )}
      {settings.map(([key, title, description]) => (
        <SettingsRow
          serverScoped
          key={key}
          title={title}
          description={description}
          control={
            <Switch
              aria-label={title}
              checked={!!p[key]}
              disabled={
                (key === "reminders" || key === "automatic" || key === "settlement") && !p.mailbox
              }
              onCheckedChange={(v) =>
                set({
                  [key]: Boolean(v),
                  ...(key === "mailbox" && !v
                    ? { settlement: false, reminders: false, automatic: false }
                    : {}),
                })
              }
            />
          }
        />
      ))}
      {monitor && (
        <>
          <SettingsRow
            serverScoped
            settingKeys={["captainMonitor"]}
            title={gt`Hourly captain checks`}
            description={
              active && p.mailbox
                ? gt`Check results, reminders and ownership without reading conversations or changing threads.`
                : gt`Checks pause unless Active mode and Peer mailbox are both on.`
            }
            control={
              <Switch
                aria-label={gt`Hourly captain checks`}
                checked={monitor.enabled}
                disabled={!writable || (!monitor.enabled && (!active || !p.mailbox))}
                onCheckedChange={(enabled) => update({ captainMonitor: { ...monitor, enabled } })}
              />
            }
          />
          <SettingsRow
            serverScoped
            settingKeys={["captainMonitor"]}
            title={gt`Weekly captain audit`}
            description={gt`Choose a project on one machine. Every Monday at 09:00 on that machine, Codex reviews diagnostics and posts a new report in Your threads. Requires hourly checks.`}
            control={
              <div className="max-w-48">
                <Select
                  value={monitor.auditProject ?? ""}
                  disabled={
                    !writable ||
                    (!monitor.auditProject && (!monitor.enabled || !active || !p.mailbox))
                  }
                  onValueChange={(value) => {
                    if (value !== null)
                      update({
                        captainMonitor: {
                          enabled: monitor.enabled,
                          ...(value ? { auditProject: value } : {}),
                        },
                      });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Weekly captain audit`}>
                    <SelectValue>
                      {monitor.auditProject ? (auditProject?.title ?? gt`Unavailable`) : gt`Off`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem value="">{gt`Off`}</SelectItem>
                    {auditProjects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            }
          />
        </>
      )}
    </>
  );
}
