import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  type CaptainPilot,
  captainRoster,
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

export function captainMaySettle(t: Candidate) {
  // A branch or worktree needs independent Git and PR checks. Leave it for explicit review.
  return (
    t.tags?.some(hasCaptainPrefix) &&
    captainRoster(t.tags).finished &&
    t.branch === null &&
    t.worktreePath === null &&
    t.linkedPullRequest == null &&
    t.branchPullRequest == null &&
    !t.pullRequests?.length &&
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

// fork: A personal conversation stays open until the user settles it. Check again
// at dispatch because the attention sidebar may have been enabled since the sweep.
export function requiresManualSettlement(
  pilot: CaptainPilot,
  thread: Pick<OrchestrationV2ThreadShell, "createdBy" | "lineage">,
) {
  return (
    pilot.mode === "active" &&
    pilot.sidebar &&
    thread.createdBy === "user" &&
    !thread.lineage.sideChat &&
    thread.lineage.relationshipToParent !== "subagent"
  );
}
