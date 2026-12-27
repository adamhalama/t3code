import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, Var } from "gt-react";
import {
  captainBinding,
  captainRoster,
  PILOT_OFF,
  type CaptainPilot,
} from "@t3tools/contracts/threadTags";
import { captainPlacement } from "@t3tools/client-runtime/state/captainPlacement";
import { environmentThreadShells } from "~/state/threads";
import { useProjects } from "~/state/entities";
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
      description={gt`Choose a machine and register its planner threads. Only workers launched with their captain name join the roster.`}
    >
      {target && target.settings.captainPilot ? (
        <CaptainControls key={target.environmentId} environment={target.environmentId} />
      ) : (
        <SettingsRow title={gt`Select one connected machine with captain support.`} />
      )}
    </SettingsSection>
  );
}

function CaptainControls({ environment }: { environment: string }) {
  const gt = useGT();
  const p = useScopedSettings((s) => s.captainPilot) ?? PILOT_OFF;
  const update = useUpdateScopedSettings();
  const set = (change: Partial<CaptainPilot>) => update({ captainPilot: { ...p, ...change } });
  const [name, setName] = useState("");
  const [id, select] = useState("");
  const projects = useProjects().filter((t) => t.environmentId === environment);
  const threads = useAtomValue(environmentThreadShells.threadShellsAtom).filter(
    (t) =>
      t.environmentId === environment &&
      !t.archivedAt &&
      !t.deletedAt &&
      !t.source.lineage.parentThreadId &&
      !t.source.delegatedFrom,
  );
  const options = threads.filter(
    (t) => !t.settledAt && !t.source.captainId && !p.roster.some((c) => c.captain === t.id),
  );
  const picked = options.find((t) => t.id === id);
  const valid =
    /^[a-z0-9][a-z0-9_-]{0,47}$/.test(name) &&
    !p.roster.some((c) => c.name === name) &&
    p.roster.length < 100;
  const preview = threads.flatMap((t) => {
    const binding = captainBinding(p, t.source);
    if (!binding || t.settledAt) return [];
    const placement = captainPlacement({
      ...t,
      isCaptain: t.id === binding.captain,
      captainView: binding.name,
    });
    return [
      {
        ...placement,
        title: t.title,
        finished: !!t.source.captainId && captainRoster(t.source.tags ?? []).finished,
      },
    ];
  });
  const active = p.mode === "active";
  const settings = [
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
      gt`Put quiet enrolled work under Agent-managed. Turn this off to see all threads in their usual sections.`,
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
            <option value="active" disabled={!p.roster.length}>{gt`Active`}</option>
          </select>
        }
      />
      <SettingsRow
        title={gt`Registered captains`}
        description={gt`Use a unique lowercase name. Names stay tied to one thread even after removal. Edit the roster while off or observing.`}
      >
        <div className="mt-2 flex flex-col gap-2 text-sm">
          {p.roster.map((c) => (
            <div key={c.captain} className="flex items-center gap-3">
              <strong>{c.name}</strong>
              <span className="truncate">
                {threads.find((t) => t.id === c.captain)?.title ?? gt`Unavailable`}
              </span>
              <Button
                variant="outline"
                size="sm"
                className="ms-auto"
                disabled={active}
                onClick={() => set({ roster: p.roster.filter((r) => r !== c) })}
              >{gt`Remove`}</Button>
            </div>
          ))}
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
          description={gt`Results marked for release still need live safety checks. Open mail and delivery receipts are available in the server report.`}
        >
          <div className="mt-1 text-sm">
            <T>
              <Var>{preview.filter((t) => t.section === "managed").length}</Var> managed ·{" "}
              <Var>{preview.filter((t) => t.section !== "managed").length}</Var> to inspect ·{" "}
              <Var>{preview.filter((t) => t.finished).length}</Var> signed off
            </T>
          </div>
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
              checked={p[key]}
              disabled={!active || ((key === "reminders" || key === "settlement") && !p.mailbox)}
              onCheckedChange={(v) =>
                set({
                  [key]: Boolean(v),
                  ...(key === "mailbox" && !v ? { settlement: false, reminders: false } : {}),
                })
              }
            />
          }
        />
      ))}
    </>
  );
}
