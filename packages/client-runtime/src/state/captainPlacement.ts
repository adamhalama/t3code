import { captainRoster } from "@t3tools/contracts/threadTags";
import type { EnvironmentThreadShell } from "./models.ts";

type Input = { isCaptain?: boolean | undefined; captainView?: string | undefined } & Partial<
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
      | Partial<Pick<EnvironmentThreadShell["source"], "tags" | "pendingRuntimeRequest">>
      | undefined;
  };

export function captainPlacement(thread: Input): {
  section: "attention" | "inspect" | "managed";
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
  if (thread.captainView && (thread.pullRequests?.length || thread.branchPullRequest))
    return attention("Review PR");
  if (thread.settledOverride === "active") return { section: "inspect", reason: "Kept active" };
  if (thread.captainView && thread.isCaptain && !owner)
    return { section: "managed", reason: thread.captainView };
  if (!valid) return { section: "inspect", reason: owner ? "Check ownership" : "Unassigned" };
  return { section: "managed", reason: owner! };
}
