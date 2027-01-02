import * as DateTime from "effect/DateTime";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import type { ProjectionSettlementCandidate } from "./ProjectionStore.ts";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  type CaptainPilot,
  captainRoster,
  representsCaptain,
  hasCaptainPrefix,
  isCaptainReceipt,
  isCaptainTag,
} from "@t3tools/contracts/threadTags";

export function changeCaptainTag(tags: readonly string[], tag: string, add: boolean) {
  if (!isCaptainTag(tag)) return "Invalid captain tag.";
  if (tags.includes(tag) === add) return tags;
  const previous = captainRoster(tags);
  if (!add && tag.startsWith("owner:") && previous.valid && previous.watchers.length > 0) {
    return "Release and remove interested captains before removing the owner.";
  }
  if (
    !add &&
    tag.startsWith("watch:") &&
    previous.valid &&
    !tags.includes("release:" + tag.slice(6))
  ) {
    return "An interested captain must release the result before leaving.";
  }
  if (add && isCaptainReceipt(tag)) {
    const [kind, captain] = tag.split(":");
    if (!previous.valid || previous.actions.length > 0)
      return "Resolve ownership and human actions first.";
    if (kind === "verified" && captain !== previous.owner)
      return "Only the owner can verify a result.";
    if (kind === "release" && !previous.verified) return "Verify the completed result first.";
  }
  // A change in the scope, participants or requested actions starts a fresh review.
  const keep = isCaptainReceipt(tag) && !(!add && tag.startsWith("verified:"));
  const remaining = tags.filter((t) => t !== tag && (keep || !isCaptainReceipt(t)));
  if (!add) return remaining;
  const next = [...remaining, tag];
  if (!tag.startsWith("action:") && !captainRoster(next).valid) {
    return "Set one owner first. Watchers must be distinct and releases must belong to participants.";
  }
  return next;
}

type Candidate = Pick<
  OrchestrationV2ThreadShell,
  | "tags"
  | "worktreePath"
  | "branch"
  | "pullRequests"
  | "branchPullRequest"
  | "linkedPullRequest"
  | "status"
  | "latestRunId"
  | "latestRunCompletedAt"
  | "pendingBackgroundTasks"
  | "pinnedAt"
  | "pendingRuntimeRequest"
  | "pendingGuestMessageCount"
  | "archivedAt"
  | "autoSettleDisabledAt"
  | "activityRunStatus"
  | "settledOverride"
>;

export function captainMaySettle(t: Candidate, finishedImplementation = false) {
  return (
    t.tags?.some(hasCaptainPrefix) &&
    captainRoster(t.tags).finished &&
    (finishedImplementation ||
      (t.branch === null &&
        t.worktreePath === null &&
        t.linkedPullRequest == null &&
        t.branchPullRequest == null &&
        !t.pullRequests?.length)) &&
    t.status === "completed" &&
    t.latestRunId !== null &&
    t.latestRunCompletedAt !== null &&
    t.pinnedAt == null &&
    t.autoSettleDisabledAt == null &&
    t.archivedAt === null &&
    t.settledOverride === null &&
    t.activityRunStatus == null &&
    t.pendingRuntimeRequest === null &&
    !t.pendingGuestMessageCount &&
    !t.pendingBackgroundTasks?.length
  );
}

// A PR reference, review assignment or shared checkout alone never makes a conversation its owner.
export function settlementRule(
  pilot: CaptainPilot | undefined,
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "id"
    | "createdBy"
    | "lineage"
    | "captainId"
    | "branch"
    | "pullRequests"
    | "branchPullRequest"
    | "linkedPullRequest"
  >,
) {
  if (pilot?.mode !== "active") return "native";
  if (pilot.roster.some((row) => representsCaptain(row, thread.id))) return "manual";
  if (thread.lineage.sideChat || thread.lineage.relationshipToParent === "subagent")
    return "native";
  if (!pilot.sidebar) return "native";
  if (
    thread.pullRequests?.some(
      (link) => link.source === "created" && link.createdInThreadId === thread.id,
    )
  )
    return "implementation";
  if (
    thread.createdBy === "user" ||
    thread.pullRequests?.length ||
    thread.linkedPullRequest ||
    thread.branchPullRequest
  )
    return "manual";
  return thread.branch ? "inactivity" : "native";
}

// Re-read this evidence under the dispatch lock. Another PR can veto settlement,
// but only the last PR opened here can supply its trigger.
export function finishedImplementation(
  t: ProjectionSettlementCandidate,
  autoSettleOnMerge: boolean,
) {
  if (
    (t.status !== "completed" && t.status !== "idle") ||
    t.pendingGuestMessageCount ||
    t.pendingBackgroundTasks?.length ||
    t.tags?.some((tag) => tag.startsWith("action:"))
  )
    return false;
  const links = visibleThreadPullRequests(t.pullRequests ?? []);
  let last = -Infinity;
  let merged = false;
  for (const link of links) {
    const pr = link.snapshot;
    if (!pr || pr.state === "open" || link.watch) return false;
    if (link.source !== "created" || link.createdInThreadId !== t.id) continue;
    const time = Date.parse((pr.state === "merged" ? pr.mergedAt : pr.closedAt) ?? "");
    if (!(time >= Date.parse(link.linkedAt))) return false;
    if (time > last) {
      last = time;
      merged = pr.state === "merged";
    }
  }
  // A personal thread can implement work in another checkout. Its starting
  // branch does not describe that work. Keep branch protection for managed
  // workers and dedicated worktrees, which may have their own unfinished work.
  if (
    t.branch &&
    (t.createdBy !== "user" || t.worktreePath !== null || t.captainId || t.linkedCaptain) &&
    !links.some(
      (l) =>
        l.source === "created" &&
        l.createdInThreadId === t.id &&
        l.snapshot?.headBranch === t.branch,
    )
  )
    return false;
  for (const ref of [t.branchPullRequest, t.linkedPullRequest]) {
    if (ref && !links.some((l) => l.url === ref.url)) return false;
  }
  return (
    (!merged || autoSettleOnMerge) &&
    last >= DateTime.toEpochMillis(t.latestResumingMessageAt ?? t.createdAt) &&
    (t.settledOverride !== "active" || !t.snoozedAt || last >= DateTime.toEpochMillis(t.snoozedAt))
  );
}
