import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";
import { makeThreadFixture } from "../../test-fixtures";
import { isAgentLive, resolveAgentActivity } from "@t3tools/client-runtime/state/thread-status";
import { partitionActiveThreadsByCaptain, resolveCaptainRowReason } from "./captainSidebar";

const localEnvironmentId = EnvironmentId.make("local");
const defaultProjectId = ProjectId.make("project-1");

function thread(
  id: string,
  overrides: Partial<ReturnType<typeof makeThreadFixture>> & {
    readonly tags?: readonly string[];
  } = {},
) {
  const { tags, ...rest } = overrides;
  const fixture = {
    ...makeThreadFixture({
      environmentId: localEnvironmentId,
      projectId: defaultProjectId,
      id: ThreadId.make(id),
      title: id,
      ...rest,
    }),
    captainView: "test",
  };
  return tags === undefined ? fixture : { ...fixture, source: { ...fixture.source, tags } };
}

function keyOf(id: string): string {
  return scopedThreadKey(scopeThreadRef(localEnvironmentId, ThreadId.make(id)));
}

describe("partitionActiveThreadsByCaptain", () => {
  it("keeps planner links and quiet group peers out of Needs you until there is an action", () => {
    const pr = {
      projectId: defaultProjectId,
      repository: "proj",
      number: 1,
      url: "https://github.com/x/y/pull/1",
    };
    const planner = { ...thread("planner", { branchPullRequest: pr }), isCaptain: true };
    const worker = {
      ...thread("worker", { tags: ["owner:test"], branchPullRequest: pr }),
      explicitReview: true,
    };
    const review = { ...thread("review", { tags: ["action:review"] }), isCaptain: true };
    const personal = { ...thread("personal"), captainView: "Unassigned" };
    const quiet = {
      ...thread("quiet"),
      captainView: "Unassigned",
      source: { ...personal.source, createdBy: "agent" as const },
    };
    const orphan = { ...quiet, captainView: "Missing captain" };
    const ask = { ...quiet, hasPendingUserInput: true };
    const result = partitionActiveThreadsByCaptain([
      planner,
      worker,
      review,
      quiet,
      orphan,
      ask,
      personal,
    ]);
    expect(
      partitionActiveThreadsByCaptain([
        { ...planner, followUp: "Test" },
        { ...quiet, followUp: "Decide" },
      ]).attentionThreads,
    ).toHaveLength(2);
    expect(result.personalThreads).toEqual([personal]);
    expect(result.plannerThreads).toEqual([planner]);
    expect(result.managedThreads).toEqual([worker]);
    expect(result.unassignedThreads).toEqual([quiet]);
    expect(result.attentionThreads).toEqual([review, ask]);
    expect(result.inspectThreads).toEqual([orphan]);
  });
  it("routes attention, inspect, and managed threads with shared reasons", () => {
    const approval = thread("approval", { hasPendingApprovals: true });
    const userInput = thread("user-input", { hasPendingUserInput: true });
    const guest = thread("guest", { pendingGuestMessageCount: 2 });
    const planReady = thread("plan-ready", {
      interactionMode: "plan",
      hasActionableProposedPlan: true,
      latestRun: {
        runId: RunId.make("run-plan"),
        status: "completed",
        requestedAt: "2026-03-09T10:00:00.000Z",
        startedAt: "2026-03-09T10:00:00.000Z",
        completedAt: "2026-03-09T10:01:00.000Z",
        assistantMessageId: null,
      },
    });
    const actionTagged = thread("action-tagged", {
      tags: ["owner:coder", "action:review", "action:merge"],
    });
    const failed = thread("failed", {
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: "boom",
        updatedAt: "2026-03-09T10:00:00.000Z",
      },
    });
    const keptActive = thread("kept-active", {
      tags: ["owner:coder"],
      settledOverride: "active",
    });
    const ambiguous = thread("ambiguous", {
      tags: ["owner:coder", "owner:reviewer"],
    });
    const unassigned = thread("unassigned", { tags: [] });
    const managed = thread("managed", { tags: ["owner:captain"] });

    const result = partitionActiveThreadsByCaptain([
      approval,
      userInput,
      guest,
      planReady,
      actionTagged,
      failed,
      keptActive,
      ambiguous,
      unassigned,
      managed,
    ]);

    expect(result.attentionThreads.map((entry) => entry.id)).toEqual([
      "approval",
      "user-input",
      "guest",
      "plan-ready",
      "action-tagged",
      "failed",
    ]);
    expect(result.inspectThreads.map((entry) => entry.id)).toEqual([
      "kept-active",
      "ambiguous",
      "unassigned",
    ]);
    expect(result.managedThreads.map((entry) => entry.id)).toEqual(["managed"]);

    expect(result.reasonByThreadKey.get(keyOf("approval"))).toBe("Approve");
    expect(result.reasonByThreadKey.get(keyOf("user-input"))).toBe("Unblock");
    expect(result.reasonByThreadKey.get(keyOf("guest"))).toBe("Guest request");
    expect(result.reasonByThreadKey.get(keyOf("plan-ready"))).toBe("Review plan");
    expect(result.reasonByThreadKey.get(keyOf("action-tagged"))).toBe("Review · Merge");
    expect(result.reasonByThreadKey.get(keyOf("failed"))).toBe("Failed");
    expect(result.reasonByThreadKey.get(keyOf("kept-active"))).toBe("Kept active");
    expect(result.reasonByThreadKey.get(keyOf("ambiguous"))).toBe("Check ownership");
    expect(result.reasonByThreadKey.get(keyOf("unassigned"))).toBe("Unassigned");
    expect(result.reasonByThreadKey.get(keyOf("managed"))).toBe("captain");
  });

  it("preserves native grouping within each captain section even when a group spans tiers", () => {
    const groupA = { id: "group-a", name: "Group A" };
    const groupB = { id: "group-b", name: "Group B" };

    const result = partitionActiveThreadsByCaptain([
      thread("solo-attn", { tags: ["owner:coder", "action:review"] }),
      thread("ga-attn-1", { group: groupA, tags: ["owner:coder", "action:test"] }),
      thread("ga-managed-1", { group: groupA, tags: ["owner:coder"] }),
      thread("solo-managed", { tags: ["owner:planner"] }),
      thread("ga-attn-2", { group: groupA, tags: ["owner:coder", "action:merge"] }),
      thread("gb-inspect-1", { group: groupB }),
      thread("solo-inspect"),
      thread("ga-managed-2", { group: groupA, tags: ["owner:reviewer"] }),
      thread("gb-inspect-2", { group: groupB }),
    ]);

    // Groups sort ahead of ungrouped items within each section (groupsFirst = true).
    expect(result.attentionThreads.map((entry) => entry.id)).toEqual([
      "ga-attn-1",
      "ga-attn-2",
      "solo-attn",
    ]);
    expect(result.inspectThreads.map((entry) => entry.id)).toEqual([
      "gb-inspect-1",
      "gb-inspect-2",
      "solo-inspect",
    ]);
    expect(result.managedThreads.map((entry) => entry.id)).toEqual([
      "ga-managed-1",
      "ga-managed-2",
      "solo-managed",
    ]);
  });
});

describe("resolveAgentActivity", () => {
  const runtime = (status: NonNullable<ReturnType<typeof thread>["runtime"]>["status"]) => ({
    status,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  });
  it.each([
    ["a run in progress", { runtime: runtime("running") }, "running", true],
    ["no run, however recent its activity", { runtime: null }, "idle", false],
    ["background monitoring after a run", { runtime: runtime("idle") }, "waiting", false],
    [
      "a run blocked on another thread",
      { runtime: runtime("running"), blockedOnThreadWait: true },
      "waiting",
      false,
    ],
    ["a turn that has not started", { runtime: runtime("queued") }, "queued", false],
    ["work on another machine", { runtime: null, remoteWorking: true }, "waiting", false],
    [
      "a run last seen before the connection dropped",
      { runtime: runtime("running"), connectionPhase: "offline" },
      null,
      false,
    ],
  ] as const)("reads %s", (_name, overrides, activity, live) => {
    const resolved = resolveAgentActivity({ ...thread("agent"), ...overrides });
    expect(resolved).toBe(activity);
    expect(isAgentLive(resolved)).toBe(live);
  });
});

describe("resolveCaptainRowReason", () => {
  it("maps attention reasons to semantic icons and replaces the status slot", () => {
    expect(
      resolveCaptainRowReason({
        section: "active",
        reason: "Approve",
        topStatusIcon: "approval",
      }),
    ).toMatchObject({
      label: "Approve",
      icon: "approval",
      replacesStatusSlot: true,
    });
    expect(
      resolveCaptainRowReason({
        section: "active",
        reason: "Review · Merge",
        topStatusIcon: null,
      }),
    ).toMatchObject({
      label: "Review · Merge",
      icon: "request",
      replacesStatusSlot: true,
    });
    expect(
      resolveCaptainRowReason({
        section: "active",
        reason: "Approve",
        topStatusIcon: "connection",
      }),
    ).toBeNull();
    expect(
      resolveCaptainRowReason({
        section: "active",
        reason: "Approve",
        topStatusIcon: null,
        isLimited: true,
      }),
    ).toBeNull();
  });

  it("shows inspect reasons only when no higher-priority status icon is active", () => {
    expect(
      resolveCaptainRowReason({
        section: "inspect",
        reason: "Unassigned",
        topStatusIcon: null,
      }),
    ).toMatchObject({
      label: "Unassigned",
      icon: null,
      replacesStatusSlot: true,
    });
    expect(
      resolveCaptainRowReason({
        section: "inspect",
        reason: "Unassigned",
        topStatusIcon: "woke",
      }),
    ).toBeNull();
  });

  it("renders managed owners as quiet non-replacing badges and ignores other shelves", () => {
    expect(
      resolveCaptainRowReason({
        section: "managed",
        reason: "coder",
        topStatusIcon: null,
      }),
    ).toMatchObject({
      label: "coder",
      icon: null,
      replacesStatusSlot: false,
    });
    expect(
      resolveCaptainRowReason({
        section: "pinned",
        reason: "Approve",
        topStatusIcon: null,
      }),
    ).toBeNull();
    expect(
      resolveCaptainRowReason({
        section: "settled",
        reason: "coder",
        topStatusIcon: null,
      }),
    ).toBeNull();
  });
});
