import {
  captainFeedbackEnabled,
  captainHealthRows,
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
  BotIcon,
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
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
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
  urgent: { rank: 3, icon: CircleAlertIcon, color: "text-destructive-foreground" },
  warning: { rank: 2, icon: TriangleAlertIcon, color: "text-warning-foreground" },
  unknown: { rank: 1, icon: CircleHelpIcon, color: "text-muted-foreground" },
  healthy: { rank: 0, icon: CircleCheckIcon, color: "text-success-foreground" },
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
  const reports = captainHealthRows(
    configs,
    now,
    m,
    scopes,
    hidden,
    threads,
    managed,
    connected,
  ).sort((a, b) => states[b.status].rank - states[a.status].rank);
  const first = reports[0];
  if (!first) return null;
  const { color, icon: Icon } = states[first.status];
  // Only total fresh readings. A partial count can make a disconnected machine look empty.
  const totals =
    first.status === "healthy"
      ? reports.reduce(
          (sum, row) => {
            const health = configs.get(row.environmentId)?.settings.captainHealth;
            return {
              planners: sum.planners + (health?.planners ?? 0),
              workers: sum.workers + (health?.workers ?? 0),
            };
          },
          { planners: 0, workers: 0 },
        )
      : null;
  return (
    <div className="@container shrink-0 px-2 pt-1">
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant={first.status === "urgent" ? "warning-outline" : "ghost-muted"}
              size="compact"
              className="w-full"
            />
          }
        >
          <Icon aria-hidden className={color} />
          <span className="min-w-0 flex-1 truncate text-start" aria-live="polite">
            {first.label}
          </span>
          {totals ? (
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
        <PopoverPopup side="top" align="start" padding="compact" width="md">
          <PopoverTitle>
            <T>Captain health</T>
          </PopoverTitle>
          {reports.map((row) => {
            const health = configs.get(row.environmentId)?.settings.captainHealth;
            const state = states[row.status];
            return (
              <section
                key={row.environmentId}
                className="mt-2 space-y-1.5 border-t border-border/60 pt-2 text-xs"
              >
                <div className="flex items-center gap-1.5">
                  <state.icon aria-hidden className={`size-3.5 shrink-0 ${state.color}`} />
                  <bdi className="min-w-0 truncate font-medium">{row.environmentLabel}</bdi>
                  <span className="ms-auto text-end">{row.label}</span>
                </div>
                <p className="text-muted-foreground">{row.detail}</p>
                {row.issues.map(({ key, label, count, thread }) => (
                  <div key={key} className="flex flex-col gap-0.5 border-s-2 border-border ps-2">
                    <div className="flex justify-between gap-2">
                      <span>{label}</span>
                      <span className="tabular-nums">{count}</span>
                    </div>
                    {thread ? (
                      <div className="min-w-0 truncate *:max-w-full">
                        <PopoverClose
                          render={<InlineButton />}
                          onClick={() => open(scopeThreadRef(row.environmentId, thread.id))}
                        >
                          <span className="truncate" dir={textDirection(thread.title)}>
                            {thread.title}
                          </span>
                        </PopoverClose>
                      </div>
                    ) : null}
                  </div>
                ))}
                {health && health.checkedAt > 0 ? (
                  <p className="text-2xs text-muted-foreground">
                    {gt`Last check ${{ time: formatDateTimeTimestamp(new Date(health.checkedAt).toISOString(), format) }}`}
                    {" · "}
                    {gt`Reminders ${{ count: health.notices }}`}
                  </p>
                ) : null}
              </section>
            );
          })}
        </PopoverPopup>
      </Popover>
    </div>
  );
}
