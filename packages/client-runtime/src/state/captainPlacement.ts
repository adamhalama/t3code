import { hiddenThreadTags } from "@t3tools/contracts/threadTags";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  isCaptainAudit,
  type CaptainIssueKind,
  type SettledCaptain,
} from "@t3tools/contracts/threadTags";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { msg, type M } from "gt-i18n";
import { captainRoster } from "@t3tools/contracts/threadTags";
import { threadKey } from "./entities.ts";
import type { OlderSettledScope } from "./olderSettledThreads.ts";
import type { EnvironmentThreadShell } from "./models.ts";

// This display label cannot collide with a lowercase captain handle. It grants no permissions.
export const QUIET_VIEW = "Unassigned";
export const MISSING_VIEW = "Missing captain";
type Input = {
  followUp?: string | undefined;
  explicitReview?: boolean | undefined;
  isCaptain?: boolean | undefined;
  captainView?: string | undefined;
} & Partial<
  Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "hasActionableProposedPlan"
    | "interactionMode"
    | "latestRun"
    | "runtime"
    | "settledOverride"
    | "pullRequests"
    | "branchPullRequest"
  >
> & {
    readonly source?:
      | Partial<
          Pick<
            EnvironmentThreadShell["source"],
            "tags" | "pendingRuntimeRequest" | "captainId" | "createdBy" | "creationSource" | "id"
          >
        >
      | undefined;
  };

// Personal placement is based on provenance. Server audit reports share this shelf without changing their creator.
export function isPersonalThread(thread: Input) {
  return (
    thread.captainView === QUIET_VIEW &&
    (thread.source?.createdBy === "user" || isCaptainAudit(thread.source))
  );
}

export function captainPlacement(thread: Input): {
  section: "attention" | "inspect" | "personal" | "managed" | "unassigned";
  reason: string;
} {
  const attention = (reason: string) => ({ section: "attention" as const, reason });
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval")
    return attention("Approve");
  if (
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest ||
    thread.source?.pendingRuntimeRequest
  )
    return attention("Unblock");
  if (thread.pendingGuestMessageCount) return attention("Guest request");
  if (
    thread.interactionMode === "plan" &&
    thread.hasActionableProposedPlan &&
    thread.latestRun?.status === "completed"
  )
    return attention("Review plan");
  const tags = thread.captainView ? (thread.source?.tags ?? []) : [];
  const { owner, actions, valid } = captainRoster(tags);
  if (actions.length)
    return attention(actions.map((a) => a.charAt(0).toUpperCase() + a.slice(1)).join(" · "));
  if (thread.latestRun?.status === "failed" || thread.runtime?.status === "failed")
    return attention("Failed");
  if (thread.followUp) return attention(thread.followUp);
  if (thread.captainView === MISSING_VIEW) return { section: "inspect", reason: "Check ownership" };
  if (
    thread.captainView &&
    (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled")
  )
    return attention("Interrupted");
  if (thread.captainView && !thread.isCaptain && !thread.explicitReview) {
    const links = thread.pullRequests ?? [];
    if (
      links.some(
        (link) =>
          link.source !== "stack-dismissed" &&
          link.snapshot?.state === "open" &&
          !link.snapshot.isDraft,
      )
    )
      return attention("Open PR");
    if (
      links.some((link) => link.source !== "stack-dismissed" && !link.snapshot) ||
      (thread.branchPullRequest &&
        !links.some((link) => link.url === thread.branchPullRequest?.url))
    )
      return { section: "inspect", reason: "Check PR" };
  }
  if (isCaptainAudit(thread.source)) return { section: "personal", reason: "Weekly audit" };
  if (isPersonalThread(thread)) return { section: "personal", reason: "Started by you" };
  if (thread.settledOverride === "active") return { section: "inspect", reason: "Kept active" };
  if (thread.captainView === QUIET_VIEW) return { section: "unassigned", reason: QUIET_VIEW };
  if (thread.captainView && thread.isCaptain && !owner)
    return { section: "managed", reason: thread.captainView };
  if (!valid) return { section: "inspect", reason: owner ? "Check ownership" : "Unassigned" };
  return {
    section: "managed",
    reason: thread.source?.captainId && thread.captainView ? thread.captainView : owner!,
  };
}

// Settled shells may be outside the loaded window. Never infer clearance from that window.
export function captainWorkLabel(row: SettledCaptain, resolve: M) {
  return [
    row.workers && resolve(msg`Workers ${{ count: row.workers }}`),
    row.linked && resolve(msg`Linked workers ${{ count: row.linked }}`),
    row.mail && resolve(msg`Pending mail ${{ count: row.mail }}`),
    row.requests && resolve(msg`Open requests ${{ count: row.requests }}`),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function settledPlannerTitle(
  row: SettledCaptain,
  environmentId: EnvironmentId,
  hiddenKeys: ReadonlySet<string>,
) {
  const key = threadKey({ environmentId, threadId: ThreadId.make(row.captain) });
  return hiddenKeys.has(key) ? "" : row.title;
}

export function plannerWarnings(
  configs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "settings">>,
  resolve: M,
  scopes: readonly OlderSettledScope[],
  hiddenKeys: ReadonlySet<string>,
) {
  return scopes.flatMap(({ environmentId, projectIds }) => {
    const settings = configs.get(environmentId)?.settings;
    if (!settings?.settledCaptains?.length) return [];
    const pilot = settings.captainPilot;
    if (pilot?.mode !== "active" || !pilot.mailbox) return [];
    const registered = new Map(pilot.roster.map((r) => [r.captain, r.project]));
    return settings.settledCaptains.flatMap((row) => {
      const project = registered.get(row.captain);
      if (!project || (projectIds && !projectIds.some((id) => id === (row.projectId ?? project))))
        return [];
      const title = settledPlannerTitle(row, environmentId, hiddenKeys);
      if (!title) return [];
      const detail = captainWorkLabel(row, resolve);
      if (!detail) return [];
      return [
        {
          environmentId,
          threadId: ThreadId.make(row.captain),
          key: JSON.stringify([environmentId, row.captain]),
          title: resolve(msg`Settled planner · ${{ title }}`),
          detail,
        },
      ];
    });
  });
}

export function isNewCaptainAudit(thread: EnvironmentThreadShell) {
  return isCaptainAudit(thread.source) && !thread.lastVisitedAt;
}

// Evaluate actual displayed membership independently of the placement decision.
function unexpectedQuietThread(
  thread: EnvironmentThreadShell,
  settings: ServerSettings,
  now: number,
) {
  return (
    !(thread.snoozedUntil && Date.parse(thread.snoozedUntil) > now) &&
    !thread.settledAt &&
    !thread.archivedAt &&
    !thread.deletedAt &&
    (thread.source.createdBy === "user" ||
      thread.isCaptain ||
      settings.captainPilot.roster.some(
        (c) => c.captain === thread.id && c.project === thread.projectId,
      ) ||
      isCaptainAudit(thread.source) ||
      thread.hasPendingApprovals ||
      thread.hasPendingUserInput ||
      !!thread.pendingSubagentRequest ||
      !!thread.source.pendingRuntimeRequest ||
      !!thread.pendingGuestMessageCount ||
      thread.latestRun?.status === "failed" ||
      !!thread.followUp ||
      thread.source.tags?.some((tag) => tag.startsWith("action:")) === true)
  );
}

export function captainFeedback(thread: EnvironmentThreadShell, section: string) {
  const reason = thread.isCaptain
    ? "planner"
    : isCaptainAudit(thread.source)
      ? "audit"
      : thread.source.createdBy === "user"
        ? "personal"
        : thread.captainView === MISSING_VIEW
          ? "orphan"
          : thread.source.linkedCaptain
            ? "linked"
            : thread.source.captainId
              ? "worker"
              : "unassigned";
  return { captainFeedback: { thread: thread.id, section, reason } };
}

function issueLabel(kind: CaptainIssueKind, resolve: M) {
  switch (kind) {
    case "missing-result":
      return resolve(msg`Worker result missing`);
    case "missing-planner":
      return resolve(msg`Planner inbox missing`);
    case "settlement":
      return resolve(msg`Check automatic settlement`);
    case "unread":
      return resolve(msg`Reminder limit reached`);
    case "uncertain":
      return resolve(msg`Reminder delivery uncertain`);
    case "stale-worker":
      return resolve(msg`Finished worker open over a day`);
    case "missing-owner":
      return resolve(msg`Worker without a planner`);
    case "unassigned":
      return resolve(msg`Unassigned worker`);
    case "failed-ci":
      return resolve(msg`Pull request checks failed`);
    case "settled-open-pr":
      return resolve(msg`Settled thread with an open pull request`);
    case "offline":
      return resolve(msg`Linked results overdue`);
    case "unavailable":
      return resolve(msg`Health check unavailable`);
    case "misplaced":
      return resolve(msg`Unexpected quiet placement`);
  }
}
export function captainHealthSummary(
  settings: ServerSettings,
  now: number,
  resolve: M,
  misplaced: readonly EnvironmentThreadShell[] = [],
) {
  if (
    !settings.captainMonitor?.enabled ||
    settings.captainPilot?.mode !== "active" ||
    !settings.captainPilot.mailbox
  )
    return null;
  const h = settings.captainHealth;
  const stale =
    !h || now - h.checkedAt > 90 * 60_000 || h.issues.some((i) => i.kind === "unavailable");
  const issues = [
    ...(h?.issues ?? []),
    ...misplaced.map((t) => ({ kind: "misplaced" as const, thread: String(t.id), count: 1 })),
  ];
  const urgent =
    h?.auditFailed ||
    issues.some((i) =>
      ["missing-result", "missing-planner", "settlement", "misplaced", "missing-owner"].includes(
        i.kind,
      ),
    );
  const status = urgent
    ? ("urgent" as const)
    : stale
      ? ("unknown" as const)
      : issues.length
        ? ("warning" as const)
        : ("healthy" as const);
  const rows = issues.map(({ kind, ...row }) => ({ ...row, label: issueLabel(kind, resolve) }));
  if (h?.auditFailed) rows.unshift({ label: resolve(msg`Weekly audit failed`), count: 1 });
  if (h && stale && !issues.some((i) => i.kind === "unavailable"))
    rows.unshift({ label: resolve(msg`Health check overdue`), count: 1 });
  const label =
    status === "urgent"
      ? resolve(msg`Captains need attention`)
      : status === "unknown"
        ? resolve(msg`Captain health unknown`)
        : status === "warning"
          ? resolve(msg`Check captains`)
          : resolve(msg`Captains healthy`);
  const detail = h
    ? [
        resolve(msg`Planners ${{ count: h.planners }}`),
        resolve(msg`Workers ${{ count: h.workers }}`),
        h.results
          ? resolve(msg`Results acknowledged ${{ count: h.archived }} of ${{ total: h.results }}`)
          : resolve(msg`No recent results`),
        resolve(msg`Placement reports ${{ count: h.feedback }}`),
      ].join(" · ")
    : resolve(msg`Waiting for the first check`);
  return { status, label, detail, issues: rows };
}

// fork: diagnostics may outlive a thread's visibility. Only a current shell can supply a link.
export function captainFeedbackEnabled(settings: ServerSettings | undefined | null) {
  return (
    settings?.captainMonitor?.enabled === true &&
    settings.captainPilot?.mode === "active" &&
    settings.captainPilot.mailbox
  );
}

export function captainHealthRows(
  configs: ReadonlyMap<
    EnvironmentId,
    Pick<ServerConfig, "settings"> & { readonly environment: { readonly label: string } }
  >,
  nowMs: number,
  resolve: M,
  scopes: readonly OlderSettledScope[],
  hiddenKeys: ReadonlySet<string>,
  threads: readonly EnvironmentThreadShell[],
  managed: readonly EnvironmentThreadShell[] = [],
  connected?: readonly EnvironmentId[],
) {
  return scopes.flatMap(({ environmentId, projectIds }) => {
    const config = configs.get(environmentId);
    if (!config || !captainFeedbackEnabled(config.settings)) return [];
    const machine = { environmentId, environmentLabel: config.environment.label };
    if (connected && !connected.includes(environmentId)) {
      return [
        {
          ...machine,
          status: "unknown" as const,
          label: resolve(msg("Captain health unavailable")),
          detail: resolve(msg("Disconnected")),
          issues: [],
        },
      ];
    }
    const hidden = hiddenThreadTags(config.settings);
    const visible = (t: EnvironmentThreadShell) =>
      t.environmentId === environmentId &&
      !t.archivedAt &&
      !t.deletedAt &&
      isListedThreadLineage(t.lineage) &&
      t.handoff?.state !== "departed" &&
      (!projectIds || projectIds.includes(t.projectId)) &&
      !hiddenKeys.has(threadKey({ environmentId, threadId: t.id })) &&
      !hidden?.some((tag) => t.source.tags?.includes(tag));
    const health = captainHealthSummary(
      config.settings,
      nowMs,
      resolve,
      managed.filter((t) => visible(t) && unexpectedQuietThread(t, config.settings, nowMs)),
    );
    if (!health) return [];
    const links = new Map<string, EnvironmentThreadShell>();
    const wanted = new Set(health.issues.flatMap((issue) => (issue.thread ? [issue.thread] : [])));
    if (wanted.size) {
      for (const t of threads) if (wanted.has(t.id) && visible(t)) links.set(t.id, t);
    }
    // Group unlinked incidents by category, without retaining hidden thread IDs as keys.
    const issues = new Map<
      string,
      { key: string; label: string; count: number; thread: EnvironmentThreadShell | undefined }
    >();
    for (const issue of health.issues) {
      const thread = issue.thread ? links.get(issue.thread) : undefined;
      const key = JSON.stringify([issue.label, thread?.id]);
      issues.set(key, {
        key,
        label: issue.label,
        count: issue.count + (issues.get(key)?.count ?? 0),
        thread,
      });
    }
    return [{ ...health, ...machine, issues: [...issues.values()] }];
  });
}

export type CaptainHealthRow = ReturnType<typeof captainHealthRows>[number];
