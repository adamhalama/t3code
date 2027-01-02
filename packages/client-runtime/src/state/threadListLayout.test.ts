import {
  captainHealthRows,
  captainHealthPanel,
  captainHealthLines,
  plannerWarnings,
  captainFeedback,
  isNewCaptainAudit,
  captainHealthSummary,
} from "./captainPlacement.ts";
import { threadKey } from "./entities.ts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mSource, type M } from "gt-i18n";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { editedThreadGroup, groupDraft, threadGroupEdits } from "../threadGroupEditor.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { threadGroupEditTargets } from "./threadGroups.ts";
import { sortActiveThreadsByOrderKey } from "./threadSort.ts";
// Import through the same entry as the apps so threadList.ts initializes before threadListLayout.ts.
import {
  buildThreadListItems,
  buildThreadListRowItems,
  changeThreadSwipe,
  DEFAULT_THREAD_SWIPES,
  getThreadListOrderedSection,
  partitionThreadList,
  resolveOlderSettledScopes,
  resolveThreadGroupHeadingAction,
  resolveThreadSwipeButtons,
  resolveThreadListSwipeActions,
  threadGroupHeadingsEqual,
  threadListRowsAreEqual,
  threadTitleActions,
  type ThreadListItem,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("offers the matching pin action in the title menu only for eligible threads", () => {
  const thread = active!;
  expect(threadTitleActions(thread, NOW)?.pin).toBe("pinThread");
  expect(threadTitleActions({ ...thread, pinnedAt: NOW }, NOW)?.pin).toBe("unpinThread");
  expect(threadTitleActions({ ...thread, archivedAt: NOW }, NOW)).toBeNull();
});

it("keeps flat project-folder rows in send order when threads share a hidden group", () => {
  const group = { id: "group-a", name: "Alpha" };
  const at = (minute: number) => `2026-06-01T00:0${minute}:00.000Z`;
  const thread = (id: string, sentAt: string, inGroup: boolean) => ({
    ...active!,
    id: ThreadId.make(id),
    createdAt: at(0),
    latestUserAuthoredMessageAt: sentAt,
    group: inGroup ? group : null,
  });
  const { activeThreads } = partitionThreadList({
    threads: [
      thread("older-grouped", at(1), true),
      thread("latest", at(3), false),
      thread("middle-grouped", at(2), true),
    ],
    now: NOW,
    sortActiveBySend: true,
    isWorking: () => false,
  });
  expect(activeThreads.map((row) => row.id)).toEqual(["latest", "middle-grouped", "older-grouped"]);
});

it("swaps Snooze into full swipe without promoting the second button when snooze is gated", () => {
  const swipes = changeThreadSwipe(DEFAULT_THREAD_SWIPES, "full", "snooze");
  expect(swipes).toEqual({ full: "snooze", secondary: "settle" });
  const defaults = { primary: "settle", secondary: "snooze" } as const;
  expect(resolveThreadSwipeButtons(defaults, swipes, active!, true, true)).toEqual({
    primary: "snooze",
    secondary: "settle",
  });
  const copy = changeThreadSwipe(swipes, "secondary", "copy-thread");
  const gated = { primary: "settle", secondary: null } as const;
  expect(resolveThreadSwipeButtons(gated, copy, active!, true, true)).toEqual({
    primary: null,
    secondary: "copy-thread",
  });
  expect(resolveThreadSwipeButtons(gated, copy, active!, false, true)).toEqual({
    primary: null,
    secondary: null,
  });
  const wake = { primary: "unsnooze", secondary: null } as const;
  expect(resolveThreadSwipeButtons(wake, swipes, active!, true, true)).toEqual(wake);
});

describe("planner visibility", () => {
  const environment = EnvironmentId.make("home");
  const planner = { name: "plan", captain: "one", project: "project" };
  const row = { captain: "one", title: "Plan", workers: 1, linked: 0, mail: 1, requests: 0 };
  const config = (
    summary: typeof row & { projectId?: ProjectId },
    roster = [planner],
    mode: "active" | "off" | "observe" = "active",
  ) => ({
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      captainPilot: { ...DEFAULT_SERVER_SETTINGS.captainPilot, mode, mailbox: true, roster },
      settledCaptains: [summary],
    },
  });
  it("shows outstanding settled planners without a loaded shell and drops stale handoffs", () => {
    const warnings = (
      summary = row,
      roster = [planner],
      mode: "active" | "off" | "observe" = "active",
    ) =>
      plannerWarnings(
        new Map([[environment, config(summary, roster, mode)]]),
        mSource,
        [{ environmentId: environment, projectIds: null }],
        new Set(),
      );
    expect(warnings()).toMatchObject([
      {
        environmentId: environment,
        threadId: "one",
        title: "Settled planner · Plan",
        detail: "Workers 1 · Pending mail 1",
      },
    ]);
    expect(warnings({ ...row, workers: 0 })[0]?.detail).toBe("Pending mail 1");
    expect(warnings({ ...row, mail: 0 })[0]?.detail).toBe("Workers 1");
    expect(warnings({ ...row, mail: 0, workers: 0 })).toEqual([]);
    expect(warnings({ ...row, title: "" })).toEqual([]);
    expect(warnings(row, [])).toEqual([]);
    expect(warnings(row, [planner], "off")).toEqual([]);
    expect(warnings(row, [planner], "observe")).toEqual([]);
  });
  it("limits settled warnings to visible planners in the selected project group", () => {
    const peer = EnvironmentId.make("peer");
    const configs = new Map([
      [environment, config({ ...row, projectId: ProjectId.make("a") })],
      [peer, config({ ...row, projectId: ProjectId.make("b") })],
    ]);
    const environmentIds = [environment, peer];
    const group = resolveOlderSettledScopes({
      environmentIds,
      projectRefs: [
        { environmentId: environment, projectId: ProjectId.make("a") },
        { environmentId: peer, projectId: ProjectId.make("b") },
      ],
    });
    const hidden = new Set([
      threadKey({ environmentId: environment, threadId: ThreadId.make("one") }),
    ]);
    expect(plannerWarnings(configs, mSource, group, hidden).map((w) => w.environmentId)).toEqual([
      peer,
    ]);
    expect(plannerWarnings(configs, mSource, group, new Set())).toHaveLength(2);
    const other = resolveOlderSettledScopes({
      environmentIds,
      scopedProjectKeys: new Set(["home:b"]),
    });
    expect(plannerWarnings(configs, mSource, other, new Set())).toEqual([]);
  });
  const monitoring = {
    ...config(row).settings,
    hideTaggedThreads: true,
    hiddenThreadTags: ["private"],
    captainMonitor: { enabled: true },
    captainHealth: {
      checkedAt: Date.parse(NOW),
      since: 0,
      planners: 1,
      workers: 1,
      results: 0,
      archived: 0,
      notices: 0,
      feedback: 0,
      auditFailed: false,
      issues: [{ kind: "missing-result" as const, thread: "one", count: 1 }],
    },
  };
  it("distinguishes a fresh hourly result, overdue health and failed weekly audits", () => {
    const check = (minutes: number, auditFailed = false) =>
      captainHealthSummary(
        {
          ...monitoring,
          captainHealth: { ...monitoring.captainHealth, issues: [], auditFailed },
        },
        Date.parse(NOW) + minutes * 60_000,
        mSource,
      );
    expect(
      captainHealthSummary(
        {
          ...monitoring,
          captainHealth: {
            ...monitoring.captainHealth,
            auditFailed: true,
            issues: [{ kind: "unavailable", count: 1 }],
          },
        },
        Date.parse(NOW),
        mSource,
      ),
    ).toMatchObject({
      status: "urgent",
      coverage: "Health check unavailable",
      detail: "Health check unavailable",
    });
    expect(check(60)).toMatchObject({ status: "healthy", issues: [] });
    expect(check(91)).toMatchObject({
      status: "unknown",
      issues: [{ label: "Health check overdue" }],
    });
    expect(check(5, true)).toMatchObject({
      status: "urgent",
      issues: [{ label: "Weekly audit failed" }],
    });
  });
  it("groups checks across machines without merging thread links or losing unnamed counts", () => {
    const ids = [environment, EnvironmentId.make("peer")];
    const panel = (connected = ids, warning = false) =>
      captainHealthPanel(
        captainHealthRows(
          new Map(
            ids.map((id) => [
              id,
              {
                environment: { label: id },
                settings: {
                  ...monitoring,
                  captainHealth: {
                    ...monitoring.captainHealth,
                    issues: [
                      { kind: "failed-ci" as const, thread: "one", count: 1 },
                      { kind: "failed-ci" as const, count: 2 },
                      ...(warning ? [{ kind: "uncertain" as const, count: 1 }] : []),
                    ],
                  },
                },
              },
            ]),
          ),
          Date.parse(NOW),
          mSource,
          ids.map((environmentId) => ({ environmentId, projectIds: null })),
          new Set(),
          ids.map((environmentId) => ({ ...active!, environmentId, id: ThreadId.make("one") })),
          [],
          connected,
        ),
        mSource,
      )!;
    const fresh = panel();
    expect(fresh).toMatchObject({
      status: "routine",
      totals: { planners: 2, workers: 2 },
      groups: [{ kind: "failed-ci", count: 6, expanded: false }],
    });
    expect(captainHealthLines(fresh, null).some((line) => line.target)).toBe(false);
    expect(captainHealthLines(fresh, "failed-ci").flatMap((line) => line.target ?? [])).toEqual(
      ids.map((environmentId) => ({ environmentId, threadId: "one" })),
    );
    expect(panel([environment], true)).toMatchObject({
      status: "warning",
      totals: null,
      groups: [
        { kind: "uncertain", expanded: true },
        { kind: "failed-ci", count: 3 },
      ],
    });
  });
  it("only links visible loaded issues from the matching machine and project", () => {
    const thread = {
      ...active!,
      environmentId: environment,
      id: ThreadId.make("one"),
      projectId: ProjectId.make("project"),
    };
    const health = (
      threads: EnvironmentThreadShell[],
      hidden = new Set<string>(),
      enabled = true,
      connected = [environment],
      managed: EnvironmentThreadShell[] = [],
    ) =>
      captainHealthRows(
        new Map([
          [
            environment,
            {
              settings: { ...monitoring, captainMonitor: { enabled } },
              environment: { label: "Home" },
            },
          ],
        ]),
        Date.parse(NOW),
        mSource,
        [{ environmentId: environment, projectIds: [thread.projectId] }],
        hidden,
        threads,
        managed,
        connected,
      );
    const peer = { ...thread, environmentId: EnvironmentId.make("peer") };
    const misplaced = {
      ...thread,
      isCaptain: false,
      source: { ...thread.source, createdBy: "agent" as const },
      snoozedUntil: NOW,
    };
    expect(
      health([misplaced], new Set(), true, [environment], [misplaced])[0]?.issues[1]?.label,
    ).toBe("Unexpected quiet placement");
    expect(
      health(
        [misplaced],
        new Set(),
        true,
        [environment],
        [{ ...misplaced, snoozedUntil: "2099-01-01T12:00:00Z" }],
      )[0]?.issues,
    ).toHaveLength(1);
    expect(health([thread, peer])[0]?.issues[0]?.thread).toBe(thread);
    for (const rows of [
      [],
      [peer],
      [{ ...thread, projectId: ProjectId.make("other") }],
      [{ ...thread, archivedAt: NOW }],
      [{ ...thread, lineage: { ...thread.lineage, sideChat: true as const } }],
      [{ ...thread, deletedAt: NOW }],
      [{ ...thread, source: { ...thread.source, tags: ["private"] } }],
    ]) {
      expect(health(rows)[0]).toMatchObject({
        status: "urgent",
        issues: [{ count: 1, thread: undefined }],
      });
    }
    const hidden = new Set([threadKey({ environmentId: environment, threadId: thread.id })]);
    expect(health([thread], hidden)[0]?.issues[0]?.thread).toBeUndefined();
    expect(health([thread], hidden, false)).toEqual([]);
    expect(health([thread], new Set(), true, [])).toMatchObject([
      {
        status: "unknown",
        label: "Captain health unavailable",
        detail: "Disconnected",
        issues: [],
      },
    ]);
  });
  const running = { ...pinned!, isCaptain: true, captainView: "build" };
  const finished = { ...working!, isCaptain: true, captainView: "review" };
  const idle = {
    ...finished,
    runtime: { ...running.runtime!, status: "idle" as const, activeRunId: null },
  };
  const input = {
    environmentId: null,
    now: NOW,
    searchQuery: "",
    workingShelfEnabled: true,
    workingShelfExpanded: false,
    managedExpanded: false,
  };

  it("only folds live runs on opt-in, even when idle monitoring counts as work", () => {
    const classify = (thread: EnvironmentThreadShell, enabled?: boolean) =>
      partitionThreadList({ ...input, threads: [thread], moveRunningPlannersToWorking: enabled });
    expect(classify(running).activeThreads).toEqual([running]);
    expect(classify(running, true).workingThreads).toEqual([running]);
    expect(classify(idle, true).activeThreads).toEqual([idle]);
    expect(classify(finished, true).activeThreads).toEqual([finished]);
    const delegated = { ...finished, remoteWorking: true };
    expect(classify(delegated, true).activeThreads).toEqual([delegated]);
    expect(classify({ ...running, hasPendingApprovals: true }, true).workingThreads).toEqual([]);
    expect(
      classify({ ...running, source: { ...running.source, tags: ["action:test"] } }, true)
        .workingThreads,
    ).toEqual([]);
    expect(classify({ ...running, pinnedAt: NOW }, true).pinnedThreads).toHaveLength(1);
  });

  it("only folds a personal conversation during its own run and by separate opt-in", () => {
    const personal = {
      ...running,
      captainView: "Unassigned",
      explicitReview: true,
      isCaptain: false,
      source: { ...running.source, createdBy: "user" as const },
    };
    const worker = {
      ...personal,
      id: ThreadId.make("unassigned-agent"),
      source: { ...personal.source, createdBy: "agent" as const },
      runtime: null,
      latestRun: null,
    };
    const view = { ...input, moveRunningPlannersToWorking: true, threads: [personal, worker] };
    expect(buildThreadListItems(view).items.map((item) => item.thread.id)).toEqual([personal.id]);
    const folded = { ...view, moveRunningPersonalToWorking: true };
    expect(buildThreadListItems(folded).workingCount).toBe(1);
    expect(buildThreadListItems(folded).items).toHaveLength(0);
    for (const override of [
      { runtime: idle.runtime },
      { hasPendingUserInput: true },
      { runtime: null, remoteWorking: true },
    ]) {
      const row = { ...personal, ...override };
      expect(
        buildThreadListItems({ ...folded, threads: [row] }).items.map((item) => item.thread.id),
      ).toEqual([row.id]);
    }
    expect(getThreadListOrderedSection({ ...view, section: "active" }).map((t) => t.id)).toEqual([
      personal.id,
    ]);
  });
  it("keeps planners in the active mobile list and move order, separate from managed workers", () => {
    const worker = {
      ...finished,
      id: ThreadId.make("worker"),
      isCaptain: false,
      source: { ...finished.source, tags: ["owner:review"] },
    };
    const unassigned = {
      ...worker,
      id: ThreadId.make("unassigned-worker"),
      captainView: "Unassigned",
      source: { ...worker.source, tags: [], createdBy: "agent" as const },
    };
    const threads = [running, finished, worker, unassigned];
    const layout = buildThreadListItems({ ...input, threads });
    expect(layout.managedCount).toBe(1);
    expect(layout.managedThreads).toEqual([worker]);
    expect(layout.unassignedThreads).toEqual([unassigned]);
    expect(layout.unassignedCount).toBe(1);
    const split = buildThreadListItems({
      ...input,
      threads: [worker, unassigned],
      unassignedExpanded: true,
    });
    const shelves = buildThreadListRowItems({
      ...split,
      pendingTasks: [],
      unassignedExpanded: true,
    });
    expect(shelves.map((s) => (s.type === "list-thread" ? s.item.displaySection : s.key))).toEqual([
      "list-unassigned-shelf",
      "unassigned",
      "list-managed-shelf",
    ]);
    const action = (
      displaySection: ThreadListItem["displaySection"],
      settledOverride: "settled" | null,
    ) =>
      resolveThreadListSwipeActions({
        displaySection,
        settledOverride,
        settlementSupported: true,
        snoozeSupported: false,
        snoozable: false,
      }).primary;
    expect(action("managed", null)).toBe("settle");
    expect(action("unassigned", null)).toBe("settle");
    expect(action("search", "settled")).toBe("unsettle");
    expect(action("settled", "settled")).toBe("unsettle");
    const headers = (runtime: EnvironmentThreadShell["runtime"]) =>
      buildThreadListRowItems({
        ...buildThreadListItems({
          ...input,
          workingShelfEnabled: false,
          threads: [
            { ...worker, runtime },
            { ...unassigned, runtime: null },
          ],
        }),
        pendingTasks: [],
      });
    const quiet = headers(null);
    const busy = headers(running.runtime);
    expect(busy).toMatchObject([
      { key: "list-unassigned-shelf", activity: "Idle", expanded: false },
      { key: "list-managed-shelf", activity: "Working", expanded: false },
    ]);
    expect(threadListRowsAreEqual(quiet[1]!, busy[1]!)).toBe(false);
    const id = ThreadId.make("captain-audit:2026-06-01");
    const audit = {
      ...worker,
      id,
      captainView: "Unassigned",
      lastVisitedAt: null,
      source: {
        ...worker.source,
        id,
        tags: [],
        createdBy: "system" as const,
        creationSource: "server" as const,
      },
    };
    const expanded = buildThreadListItems({
      ...input,
      threads: [worker, audit],
      managedExpanded: true,
    });
    expect(expanded.items.map((i) => [i.thread.id, i.displaySection])).toEqual([
      [audit.id, "active"],
      [worker.id, "managed"],
    ]);
    expect(isNewCaptainAudit(audit)).toBe(true);
    expect(isNewCaptainAudit({ ...audit, lastVisitedAt: NOW })).toBe(false);
    expect(captainFeedback(audit, "active")).toEqual({
      captainFeedback: { thread: id, section: "active", reason: "audit" },
    });
    expect(
      buildThreadListItems({ ...input, threads: [worker], searchQuery: worker.title }).items[0]
        ?.displaySection,
    ).toBe("search");
    expect(layout.items.map((item) => item.thread.id).sort()).toEqual(
      [running.id, finished.id].sort(),
    );
    expect(
      getThreadListOrderedSection({ threads, now: NOW, section: "active" })
        .map((t) => t.id)
        .sort(),
    ).toEqual([running.id, finished.id].sort());
    const folded = buildThreadListItems({ ...input, threads, moveRunningPlannersToWorking: true });
    expect(folded.workingCount).toBe(1);
    expect(folded.items.map((item) => item.thread.id)).toEqual([finished.id]);
    const noWorking = buildThreadListItems({
      ...input,
      threads,
      moveRunningPlannersToWorking: true,
      workingShelfEnabled: false,
    });
    expect(noWorking.items.map((item) => item.thread.id).sort()).toEqual(
      [running.id, finished.id].sort(),
    );
  });
});

describe("buildThreadListItems", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "list-thread" ? row.item.thread.id : row.type))).toEqual(
      [
        pinned!.id,
        active!.id,
        "list-working-shelf",
        working!.id,
        "list-settled-shelf",
        settledOpen!.id,
      ],
    );
  });

  it("lays out collapsible group headings and shares snooze wake labels", () => {
    const groupA = { id: "group-a", name: "Alpha" };
    const icon = { kind: "lucide", name: "bug", color: "red" } as const;
    const groupB = { id: "group-b", name: "Beta" };
    const wakeAt = "2026-06-03T09:00:00.000Z";
    const threads = [
      {
        ...settledOther!,
        id: ThreadId.make("archived"),
        archivedAt: NOW,
        group: { ...groupA, icon: { ...icon, name: "star" } },
      },
      {
        ...settledOther!,
        id: ThreadId.make("hidden"),
        environmentId: EnvironmentId.make("hidden"),
        group: { ...groupA, icon },
      },
      { ...active!, group: groupA, pullRequests: working!.pullRequests },
      {
        ...working!,
        group: groupA,
        pullRequests: [...working!.pullRequests, ...pinned!.pullRequests],
      },
      { ...pinned!, pinnedAt: null, group: null },
      {
        ...settledOther!,
        id: settledOpen!.id,
        snoozedUntil: wakeAt,
        group: groupB,
      },
      {
        ...settledOther!,
        snoozedUntil: wakeAt,
        group: groupB,
      },
    ];
    const selectedKey = `${settledOpen!.environmentId}:${settledOpen!.id}`;
    const layout = buildThreadListItems({
      threads,
      environmentId: active!.environmentId,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
      selectedThreadKey: selectedKey,
      toggledGroupKeys: new Set([groupA.id]),
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      snoozedShelfExpanded: true,
      snoozeLabelNow: NOW,
    });

    const heading = layout.groupHeadings![0]!.heading;

    expect(heading.group.icon).toEqual(icon);
    expect(threadGroupEditTargets(threads, groupA.id).map((thread) => thread.id)).toEqual([
      "hidden",
      active!.id,
      working!.id,
    ]);
    const draft = groupDraft(groupA, threads);
    expect(editedThreadGroup({ ...draft, name: "Renamed" })?.icon).toEqual(icon);
    expect(editedThreadGroup({ ...draft, iconName: undefined })).toEqual(groupA);
    const live = { ...groupA, name: "Remote", icon: { ...icon, name: "star" } };
    const members = [{ ...active!, group: live }];
    expect(threadGroupEdits({ ...draft, name: "Local" }, members)[0]?.group).toEqual({
      ...live,
      name: "Local",
    });
    expect(threadGroupEdits({ ...draft, iconName: undefined }, members)[0]?.group).toEqual({
      id: groupA.id,
      name: live.name,
    });
    expect(threadGroupHeadingsEqual(heading, { ...heading, group: groupA })).toBe(false);
    expect(rows[0]).toMatchObject({ heading: { pullRequestCount: 2 } });
    // Active groupA is toggled collapsed (no selected thread -> 0 rows under its heading).
    // Snoozed groupB starts collapsed, keeping only the selected thread with groupEnd/groupActive.
    expect(
      rows.map((row) =>
        row.type === "list-group"
          ? `group:${row.heading.section}:${row.heading.group.id}:${row.heading.collapsed}:${row.sharedWakeLabelText !== undefined}`
          : row.type === "list-thread"
            ? `${row.item.thread.id}:end=${row.item.groupEnd === true}:active=${row.item.groupActive === true}:wake=${row.snoozeWakeLabelText !== undefined}:div=${row.showTrailingDivider}`
            : row.type,
      ),
    ).toEqual([
      "group:active:group-a:true:false",
      `${pinned!.id}:end=false:active=false:wake=false:div=false`,
      "list-snoozed-shelf",
      "group:snoozed:group-b:true:true",
      `${settledOpen!.id}:end=true:active=true:wake=false:div=false`,
    ]);
  });

  it("sorts pinned and active threads once per shell update for move order and layout", () => {
    const at = (minute: number) => `2026-06-01T${String(minute).padStart(2, "0")}:00:00.000Z`;
    // Only the section sorts read order keys here, so key reads count sort passes.
    const keyReads = { pinned: 0, active: 0 };
    const threads = Array.from({ length: 12 }, (_, index) =>
      Object.defineProperties(
        {
          ...active!,
          id: ThreadId.make(`thread-${index}`),
          createdAt: at(index),
          updatedAt: at(index),
          pinnedAt: index < 4 ? at(index) : null,
          settledOverride: index >= 9 ? ("settled" as const) : null,
        },
        {
          pinOrderKey: { get: () => (keyReads.pinned++, null) },
          activeOrderKey: { get: () => (keyReads.active++, null) },
        },
      ),
    );
    const shellUpdate = (input: typeof threads) => {
      keyReads.pinned = 0;
      keyReads.active = 0;
      const order = [
        ...getThreadListOrderedSection({ threads: input, section: "pinned", now: NOW }),
        ...getThreadListOrderedSection({ threads: input, section: "active", now: NOW }),
      ];
      const layout = buildThreadListItems({
        threads: input,
        environmentId: null,
        searchQuery: "",
        now: NOW,
      });
      return { order, layout, reads: { ...keyReads } };
    };
    shellUpdate(threads);
    const updated = threads.map((thread) =>
      thread.id === "thread-6" ? { ...thread, title: "Renamed" } : thread,
    );
    const { order, layout, reads } = shellUpdate(updated);
    keyReads.active = 0;
    sortActiveThreadsByOrderKey(updated.slice(4, 9), undefined, updated);
    expect(
      [reads.pinned, reads.active],
      "order key reads by pinned and active sorts for one shell update",
    ).toEqual([0, keyReads.active]);
    expect(layout.items.slice(0, order.length).map((item) => item.thread)).toEqual(order);
  });
});

it("runs a group heading's Pin and Snooze on the group's current threads", () => {
  const group = { id: "group-a", name: "Alpha" };
  const pinnedAt = "2026-06-01T00:00:00.000Z";
  const threads = [
    { ...pinned!, pinnedAt, group },
    { ...active!, group },
    // Pinned on a machine the list filters out: it would keep the group in Pinned.
    { ...settledOther!, environmentId: EnvironmentId.make("hidden"), pinnedAt, group },
  ];
  const headingIn = (environmentId: EnvironmentId | null, list = threads) =>
    buildThreadListItems({ threads: list, environmentId, searchQuery: "", now: NOW })
      .groupHeadings![0]!.heading;
  const ids = (plan: ReturnType<typeof resolveThreadGroupHeadingAction>) =>
    "threads" in plan ? [plan.kind, plan.threads.map((thread) => thread.id)] : [plan.kind];

  const pinnedHeading = headingIn(active!.environmentId);
  expect(pinnedHeading.section).toBe("pinned");
  expect(
    ids(
      resolveThreadGroupHeadingAction({ heading: pinnedHeading, action: "pin", threads, now: NOW }),
    ),
  ).toEqual(["unpin", [pinned!.id, settledOther!.id]]);

  const unpinned = threads.slice(0, 2).map((thread) => ({ ...thread, pinnedAt: null }));
  const activeHeading = headingIn(null, unpinned);
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "pin",
        threads: unpinned,
        now: NOW,
      }),
    ),
  ).toEqual(["pin", activeHeading.threadKeys.map((key) => key.split(":")[1])]);
  // A thread that left the group since the heading rendered is not changed.
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "settle",
        threads: [unpinned[0]!, { ...unpinned[1]!, group: null }],
        now: NOW,
      }),
    ),
  ).toEqual(["settle", [unpinned[0]!.id]]);
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, hasPendingApprovals: true }],
      now: NOW,
    }),
  ).toMatchObject({ kind: "cannot-snooze", thread: { id: active!.id } });
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, pendingGuestMessageCount: 1 }],
      now: NOW,
    }),
  ).toMatchObject({
    kind: "cannot-snooze",
    reason: "A guest sent this thread a message. Review it before snoozing the thread.",
  });
});

describe("buildThreadListRowItems time labels", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the clock and the shell's status on every build", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const ago = (clock: string) => `2026-06-01T${clock}:00.000Z`;
    const thread = {
      ...settledOther!,
      latestRun: null,
      runtime: null,
      settledAt: ago("22:30"),
      latestUserMessageAt: null,
      updatedAt: ago("23:55"),
    };
    const row = (
      shell: ThreadListItem["thread"],
      extra: Partial<ThreadListItem> = {},
    ): ThreadListItem => ({
      thread: shell,
      variant: "card",
      snoozed: false,
      pinned: false,
      wokeAt: null,
      isLast: false,
      ...extra,
    });
    const labels = (items: ReadonlyArray<ThreadListItem>, resolve: M = mSource) =>
      buildThreadListRowItems({ items, pendingTasks: [], resolve }).map((entry) =>
        entry.type === "list-thread" ? entry.timeLabel : entry.type,
      );

    expect(
      labels([
        row(thread),
        row(thread, { variant: "slim" }),
        row(thread, { variant: "slim", snoozed: true }),
        row(thread, { wokeAt: ago("23:59") }),
        row({ ...thread, updatedAt: "", createdAt: "bad" }),
      ]),
    ).toEqual(["5m", "1h", "5m", "", ""]);

    vi.setSystemTime(Date.parse(NOW) + 60_000);
    expect(labels([row(thread)])).toEqual(["6m"]);
    expect(labels([row(thread)], ((message) => `x${mSource(message)}`) as M)).toEqual(["x6m"]);
    expect(labels([row({ ...thread, hasPendingApprovals: true })])).toEqual([""]);
  });

  const tickRows = (minute: number, threads: ReadonlyArray<ThreadListItem["thread"]>) => {
    const now = `2026-06-02T00:${String(minute).padStart(2, "0")}:00.000Z`;
    vi.setSystemTime(Date.parse(now));
    const items = threads.map((thread): ThreadListItem => ({
      thread,
      variant: thread.settledAt === null ? "card" : "slim",
      snoozed: thread.snoozedUntil != null,
      pinned: false,
      wokeAt: null,
      isLast: false,
    }));
    return buildThreadListRowItems({
      items,
      pendingTasks: [],
      snoozeLabelNow: now,
    });
  };
  const invalidatedRows = (
    before: ReturnType<typeof tickRows>,
    after: ReturnType<typeof tickRows>,
  ) => after.filter((row, index) => !threadListRowsAreEqual(before[index]!, row)).length;

  it("keeps snoozable rows with unchanged labels equal across minute ticks", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const hoursAgo = (hours: number) =>
      `2026-06-01T${String(24 - hours).padStart(2, "0")}:00:00.000Z`;
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = Array.from({ length: 6 }, (_, index) => ({
      ...quiet,
      id: ThreadId.make(`quiet-${index}`),
      updatedAt: hoursAgo(2 + index),
      settledAt: index % 2 === 0 ? null : hoursAgo(3 + index),
    }));
    let previous = tickRows(0, threads);
    let invalidated = 0;
    for (let minute = 1; minute <= 10; minute += 1) {
      const next = tickRows(minute, threads);
      invalidated += invalidatedRows(previous, next);
      previous = next;
    }
    expect(invalidated, "rows invalidated by minute ticks with unchanged labels").toBe(0);
  });

  it("still invalidates rows whose time or wake label changes on a minute tick", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = [
      {
        ...quiet,
        id: ThreadId.make("recent"),
        settledAt: null,
        updatedAt: "2026-06-01T23:55:00.000Z",
      },
      {
        ...quiet,
        id: ThreadId.make("waking"),
        settledAt: null,
        updatedAt: "2026-06-01T20:00:00.000Z",
        snoozedUntil: "2026-06-02T00:05:00.000Z",
      },
    ];
    const before = tickRows(0, threads);
    const after = tickRows(1, threads);
    expect(
      after.map((row) =>
        row.type === "list-thread" ? [row.timeLabel, row.snoozeWakeLabelText] : [],
      ),
    ).toEqual([
      ["6m", undefined],
      ["", "4m"],
    ]);
    expect(
      before.map((row) => (row.type === "list-thread" ? row.snoozeWakeLabelText : "")),
    ).toEqual([undefined, "5m"]);
    expect(invalidatedRows(before, after)).toBe(2);
  });
});
