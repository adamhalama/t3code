import {
  captainFeedbackEnabled,
  captainHealthRows,
  captainHealthPanel,
  captainFeedback,
} from "@t3tools/client-runtime/state/captainPlacement";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isAtomCommandOutcomeUnknown, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { resolveOlderSettledScopes } from "@t3tools/client-runtime/state/thread-list";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type M, msg, T, useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  BotIcon,
  ClockIcon,
  UserRoundSearchIcon,
  CircleXIcon,
  MonitorIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleHelpIcon,
  TriangleAlertIcon,
  UsersRoundIcon,
} from "lucide-react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useHiddenThreadKeys, useServerConfigs } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { textDirection } from "../../textDirection";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import type { SidebarSection } from "../Sidebar.logic";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { toastManager } from "../ui/toast";

export function placementReport(
  thread: EnvironmentThreadShell,
  section: SidebarSection | undefined,
) {
  const { environmentId } = thread;
  const settings = appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
  if (
    !section ||
    !captainFeedbackEnabled(settings) ||
    !readEnvironmentScope(environmentId, AuthAccessWriteScope)
  )
    return null;
  const patch = captainFeedback(thread, section);
  return appAtomRegistry.get(
    serverEnvironment.updateSettings.permissionAtom(environmentId, { patch }),
  )
    ? patch
    : null;
}

const reporting = new Set<string>();
export async function submitPlacementReport(
  environmentId: EnvironmentId,
  patch: ReturnType<typeof captainFeedback>,
  resolve: M,
) {
  const key = JSON.stringify([environmentId, patch.captainFeedback]);
  if (reporting.has(key)) return;
  reporting.add(key);
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId, input: { patch } },
    { reportFailure: false },
  );
  reporting.delete(key);
  if (result._tag === "Success") {
    toastManager.add({ type: "success", title: resolve(msg("Placement report saved")) });
  } else {
    toastManager.add({
      type: "error",
      title: isAtomCommandOutcomeUnknown(result)
        ? resolve(msg("Could not confirm the placement report"))
        : resolve(msg("Could not save the placement report")),
    });
  }
}

const states = {
  routine: { icon: ActivityIcon, color: "text-muted-foreground" },
  urgent: { icon: CircleAlertIcon, color: "text-destructive-foreground" },
  warning: { icon: TriangleAlertIcon, color: "text-warning-foreground" },
  unknown: { icon: CircleHelpIcon, color: "text-muted-foreground" },
  healthy: { icon: CircleCheckIcon, color: "text-success-foreground" },
};

export function CaptainHealthFooter({
  scopes,
  connected,
  threads,
  managed,
  open,
}: {
  scopes: ReturnType<typeof resolveOlderSettledScopes>;
  connected: readonly EnvironmentId[];
  threads: readonly EnvironmentThreadShell[];
  managed: readonly EnvironmentThreadShell[];
  open: (ref: ScopedThreadRef) => void;
}) {
  const configs = useServerConfigs();
  const hidden = useHiddenThreadKeys();
  const m = useMessages();
  const gt = useGT();
  const format = useClientSettings((s) => s.timestampFormat);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const reports = captainHealthRows(configs, now, m, scopes, hidden, threads, managed, connected);
  const panel = captainHealthPanel(reports, m);
  if (!panel) return null;
  const { status, label, totals, groups, machines } = panel;
  const { color, icon: Icon } = states[status];
  const triggerClass =
    "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-start text-xs hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  const chevron =
    "size-3 shrink-0 text-muted-foreground rtl:rotate-180 [[aria-expanded=true]_&]:rotate-90";
  return (
    <div className="@container shrink-0 px-2 pt-1">
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant={
                status === "urgent"
                  ? "destructive-outline"
                  : status === "warning"
                    ? "warning-outline"
                    : "ghost-muted"
              }
              size="compact"
              className="w-full"
            />
          }
        >
          <Icon aria-hidden className={color} />
          <span className="min-w-0 flex-1 truncate text-start" aria-live="polite">
            {label}
          </span>
          {totals && status !== "urgent" && status !== "warning" ? (
            <span className="hidden items-center gap-1.5 text-2xs tabular-nums @[16rem]:inline-flex">
              <span className="sr-only">{gt`Planners ${{ count: totals.planners }}`}</span>
              <UsersRoundIcon aria-hidden />
              <span aria-hidden>{totals.planners}</span>
              <span className="sr-only">{gt`Workers ${{ count: totals.workers }}`}</span>
              <BotIcon aria-hidden />
              <span aria-hidden>{totals.workers}</span>
            </span>
          ) : null}
          <ChevronRightIcon aria-hidden className="rtl:rotate-180" />
        </PopoverTrigger>
        <PopoverPopup
          side="top"
          align="start"
          padding="compact"
          width="md"
          className="**:data-[slot=popover-viewport]:max-h-[min(70dvh,28rem,var(--available-height))]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 pt-1">
            <PopoverTitle>
              <T>Captain health</T>
            </PopoverTitle>
            <span className="text-2xs tabular-nums text-muted-foreground">{panel.summary}</span>
          </div>
          {machines.map((machine) =>
            machine.coverage ? (
              <div
                key={machine.environmentId}
                className="flex items-center gap-2 border-t border-border/60 py-2 text-xs text-warning-foreground"
              >
                <CircleHelpIcon className="size-3.5 shrink-0" />
                <bdi className="min-w-0 truncate font-medium">{machine.environmentLabel}</bdi>
                <span className="ms-auto">{machine.coverage}</span>
              </div>
            ) : null,
          )}
          {!groups.length && totals ? (
            <div className="flex items-center gap-2 border-t border-border/60 py-3 text-xs">
              <CircleCheckIcon className="size-4 text-success-foreground" />
              {label}
            </div>
          ) : null}
          {groups.length ? (
            <div className="-mx-1 border-t border-border/60 py-1">
              {groups.map((group) => {
                const IssueIcon =
                  group.kind === "failed-ci"
                    ? CircleXIcon
                    : group.kind === "unassigned"
                      ? UserRoundSearchIcon
                      : group.kind === "stale-worker"
                        ? ClockIcon
                        : group.kind === "settled-open-pr"
                          ? PullRequestGlyph.pullRequest
                          : TriangleAlertIcon;
                return (
                  <Collapsible key={group.kind} defaultOpen={group.expanded}>
                    <CollapsibleTrigger className={triggerClass}>
                      <IssueIcon
                        aria-hidden
                        className={`size-3.5 shrink-0 ${group.urgent ? "text-destructive-foreground" : group.expanded || group.kind === "failed-ci" ? "text-warning-foreground" : "text-muted-foreground"}`}
                      />
                      <span className="font-medium">{group.label}</span>
                      <span className="ms-auto rounded bg-muted px-1.5 text-2xs font-medium tabular-nums">
                        {group.count}
                      </span>
                      <ChevronRightIcon aria-hidden className={chevron} />
                    </CollapsibleTrigger>
                    <CollapsiblePanel animate={false}>
                      <div className="mb-1 ms-3 border-s border-border/70 ps-1">
                        {group.entries.map(
                          ({ key, environmentId, threadId, title, machine, count }) => {
                            const content = (
                              <>
                                {title ? (
                                  <span
                                    className="min-w-0 line-clamp-2 text-start text-xs font-normal wrap-anywhere group-hover/entry:underline"
                                    dir={textDirection(title)}
                                  >
                                    {title}
                                  </span>
                                ) : null}
                                <bdi
                                  className={
                                    title
                                      ? "ms-auto max-w-[45%] shrink-0 truncate text-2xs text-muted-foreground"
                                      : "truncate"
                                  }
                                >
                                  {machine}
                                </bdi>
                                {count > 1 ? (
                                  <span className="shrink-0 whitespace-nowrap text-2xs tabular-nums">
                                    × {count}
                                  </span>
                                ) : null}
                              </>
                            );
                            return threadId ? (
                              <PopoverClose
                                key={key}
                                render={
                                  <Button
                                    size="sm-multiline"
                                    variant="ghost"
                                    className="group/entry w-full"
                                  />
                                }
                                onClick={() => open(scopeThreadRef(environmentId, threadId))}
                              >
                                {content}
                              </PopoverClose>
                            ) : (
                              <div
                                key={key}
                                className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground"
                              >
                                {content}
                              </div>
                            );
                          },
                        )}
                      </div>
                    </CollapsiblePanel>
                  </Collapsible>
                );
              })}
            </div>
          ) : null}
          <div className="-mx-1 border-t border-border/60 pt-1">
            <Collapsible>
              <CollapsibleTrigger className={`${triggerClass} text-muted-foreground`}>
                <MonitorIcon aria-hidden className="size-3.5 shrink-0" />
                <span>{panel.machineLabel}</span>
                <span className="ms-auto text-2xs tabular-nums">{machines.length}</span>
                <ChevronRightIcon aria-hidden className={chevron} />
              </CollapsibleTrigger>
              <CollapsiblePanel animate={false}>
                <div className="space-y-2 px-2 py-1 text-xs">
                  {machines.map((machine) => (
                    <div key={machine.environmentId}>
                      <bdi className="font-medium">{machine.environmentLabel}</bdi>
                      {machine.checkedAt ? (
                        <div className="text-2xs text-muted-foreground">{gt`Last check ${{ time: formatDateTimeTimestamp(new Date(machine.checkedAt).toISOString(), format) }}`}</div>
                      ) : null}
                      <p className="text-muted-foreground">{machine.detail}</p>
                    </div>
                  ))}
                  <p className="text-2xs text-muted-foreground">{panel.explanation}</p>
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </div>
        </PopoverPopup>
      </Popover>
    </div>
  );
}
