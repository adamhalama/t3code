import { captainRoster } from "@t3tools/contracts/threadTags";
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
            "tags" | "pendingRuntimeRequest" | "captainId" | "createdBy"
          >
        >
      | undefined;
  };

// fork: only the recorded creator distinguishes a personal conversation from an
// unassigned worker. A title, lack of tags or recent user reply does not establish it.
export function isPersonalThread(thread: Input) {
  return thread.captainView === QUIET_VIEW && thread.source?.createdBy === "user";
}

export function captainPlacement(thread: Input): {
  section: "attention" | "inspect" | "personal" | "managed";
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
  if (isPersonalThread(thread)) return { section: "personal", reason: "Started by you" };
  if (thread.settledOverride === "active") return { section: "inspect", reason: "Kept active" };
  if (thread.captainView === QUIET_VIEW)
    return { section: "managed", reason: "Quiet · unassigned" };
  if (thread.captainView && thread.isCaptain && !owner)
    return { section: "managed", reason: thread.captainView };
  if (!valid) return { section: "inspect", reason: owner ? "Check ownership" : "Unassigned" };
  return {
    section: "managed",
    reason: thread.source?.captainId && thread.captainView ? thread.captainView : owner!,
  };
}
