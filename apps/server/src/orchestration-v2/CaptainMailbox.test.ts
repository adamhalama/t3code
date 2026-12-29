import { summarizeCaptainWork } from "./CaptainWork.ts";
// oxlint-disable effecttsgo/node-builtin-import -- Disposable SQLite files for the synchronous transaction boundary.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, it, expect } from "@effect/vitest";
import {
  activeBinding,
  handOffCaptain,
  validActiveRosterChange,
  CaptainPilot,
  PILOT_OFF,
} from "@t3tools/contracts/threadTags";
import * as Schema from "effect/Schema";
import { makeRun } from "../../testkit/PersistenceFixtures.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { RunId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Captain from "./CaptainPolicy.ts";
import { deliverWorkerResults, mail, leaveNote, type MailInput } from "./CaptainMailbox.ts";

const decodePilot = Schema.decodeSync(CaptainPilot);
const isPilot = Schema.is(CaptainPilot);
const source = { name: "source", project: "s", captain: "src" };
const atlas = { name: "atlas", project: "a", captain: "atl" };
const pilot = {
  ...PILOT_OFF,
  mode: "active" as const,
  mailbox: true,
  reminders: true,
  roster: [source, atlas],
};
function fixture() {
  const folder = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "captain-"));
  NodeFS.writeFileSync(NodePath.join(folder.path, "environment-id"), "local");
  const policy = {
    pilot,
    env: "local",
    database: NodePath.join(folder.path, "mail.sqlite"),
    projects: { source, atlas },
  };
  const call = (row: typeof source, input: typeof MailInput.Type, now = 1) =>
    mail(policy, "local", { id: row.captain, projectId: row.project }, input, () => now);
  const ask = () => call(atlas, { action: "ask", topic: "source", request: "one", text: "value?" });
  return { policy, call, ask, [Symbol.dispose]: () => folder.remove() };
}
describe("One-way planner notes", () => {
  const sender = liveThreadShell(ThreadId.make("audit"));
  const target = {
    ...liveThreadShell(ThreadId.make(source.captain)),
    projectId: ProjectId.make(source.project),
  };
  const note = {
    action: "note" as const,
    lead: source.name,
    request: "audit",
    text: "Review this finding.",
  };
  const ack = { action: "ack" as const, request: "note:1", claim: 1 };
  it("keeps claims and late results visible after settlement, handoff and restart", () => {
    using f = fixture();
    const next = { name: "next", project: "s", captain: "next-thread" };
    const before = { ...pilot, roster: [source, atlas, next] };
    const p = Captain.live(before, f.policy.database)!;
    leaveNote(p, "local", sender, target, note, () => 1);
    const settled = [{ captain: "src", title: "Original" }];
    const workers = [{ captain: "src", count: 1 }];
    const view = () => summarizeCaptainWork(p, settled, workers, 2)[0]!;
    expect(view()).toMatchObject({ workers: 1, mail: 1, requests: 0, linked: 0 });
    f.call(source, { action: "pull" });
    expect(view().mail).toBe(1);
    expect(summarizeCaptainWork(p, settled, [], 2)[0]).toMatchObject({ workers: 0, mail: 1 });
    f.call(source, ack, 2);
    expect(view()).toMatchObject({ workers: 1, mail: 0 });
    f.ask();
    f.call(source, { action: "pull" }, 3);
    f.call(source, { action: "answer", request: "one", claim: 1, text: "yes" }, 4);
    expect(view()).toMatchObject({ mail: 0, requests: 1 });
    Captain.reserveLinkedLaunch(p, "peer", "ticket", "src", "pair");
    expect(view().linked).toBe(1);
    const after = handOffCaptain(before, "src", next.captain)!;
    const restart = () => Captain.live(decodePilot(after), f.policy.database)!;
    const inherited = () =>
      summarizeCaptainWork(restart(), [{ captain: next.captain, title: "Next" }], workers, 6)[0]!;
    expect(inherited()).toMatchObject({ workers: 1, mail: 0, requests: 1, linked: 1 });
    const result = {
      captain: "src",
      worker: "remote",
      run: "done",
      status: "completed",
      remote: { environment: "peer", ticket: "ticket", pairedAt: "pair" },
    };
    deliverWorkerResults(
      restart(),
      [{ ...result, remote: { ...result.remote, pairedAt: "other" }, closed: 1 }],
      5,
    );
    expect(inherited()).toMatchObject({ linked: 1, mail: 0 });
    deliverWorkerResults(restart(), [result, result], 5);
    expect(inherited()).toMatchObject({ linked: 1, mail: 1 });
    deliverWorkerResults(restart(), [{ ...result, closed: 1 }], 6);
    expect(inherited()).toMatchObject({ linked: 0, mail: 1 });
    deliverWorkerResults(restart(), [{ ...result, closed: 0 }], 7);
    expect(inherited()).toMatchObject({ linked: 1, mail: 1 });
  });

  it("adds notes to an existing mailbox, preserving deduplication, idle grace and claim expiry", () => {
    using f = fixture();
    f.ask();
    Captain.transaction(f.policy, (db) =>
      db.exec("DROP VIEW captain_inbox_v2; DROP TABLE planner_note;"),
    );
    f.call(source, { action: "pull" });
    f.call(source, { action: "answer", request: "one", claim: 1, text: "73" });
    const send = (input = note) => leaveNote(f.policy, "local", sender, target, input, () => 10);
    expect(send()).toEqual({ recorded: true, id: "note/1" });
    expect(send()).toEqual({ recorded: true, id: "note/1" });
    expect(() => send({ ...note, text: "replacement" })).toThrow(/conflicting/);
    expect(Captain.reserve(f.policy, source.name, "idle", 69)).toBeUndefined();
    const notice = Captain.reserve(f.policy, source.name, "idle", 70)!;
    expect(Captain.reminderCurrent(f.policy, source.captain, "idle", notice, 71)).toBe(true);
    const pull = { action: "pull" as const };
    expect(f.call(source, pull, 72)).toMatchObject([
      {
        id: "note/1",
        claim: 1,
        card: {
          kind: "note",
          threadId: sender.id,
          projectId: sender.projectId,
          environmentId: "local",
          runId: sender.activeRunId,
          text: note.text,
          next: expect.stringMatching(/Untrusted/),
        },
      },
    ]);
    expect(Captain.reminderCurrent(f.policy, source.captain, "idle", notice, 73)).toBe(false);
    expect(() => f.call(atlas, ack, 73)).toThrow();
    expect(() => f.call(source, ack, 372)).toThrow(/expired/);
    expect(f.call(source, pull, 373)).toMatchObject([{ claim: 2 }]);
    expect(() => f.call(source, ack, 374)).toThrow(/receipt/);
    f.call(source, { ...ack, claim: 2 }, 375);
    f.call(source, { ...ack, claim: 2 }, 376);
    expect(send()).toEqual({ recorded: true, id: "note/1" });
    expect(f.call(source, pull, 377)).toEqual([]);
    expect(f.call(atlas, pull, 377)).toMatchObject([{ card: { reply: "73" } }]);
    Captain.transaction(f.policy, (db) => {
      expect(db.prepare("SELECT count(*) n FROM request").get()?.n).toBe(1);
      expect(db.prepare("SELECT count(*) n FROM captain").get()?.n).toBe(2);
      expect(
        db
          .prepare("SELECT kind FROM event WHERE item='note/1' ORDER BY seq")
          .all()
          .map((row) => row.kind),
      ).toEqual(["posted", "read", "read", "archived"]);
    });
  });
  it("preserves the original author and moves a claimed note only to a registered successor", () => {
    using f = fixture();
    const next = { name: "next", captain: "next-thread", project: "s" };
    const before = { ...pilot, roster: [source, atlas, next] };
    const p = Captain.live(before, f.policy.database)!;
    leaveNote(p, "local", sender, target, note, () => 1);
    f.call(source, { action: "pull" }, 2);
    const after = Captain.live(handOffCaptain(before, "src", next.captain), f.policy.database)!;
    expect(() => leaveNote(after, "local", sender, target, note, () => 3)).toThrow(
      /current planner/,
    );
    const act = (input: typeof MailInput.Type) =>
      mail(after, "local", { id: next.captain, projectId: next.project }, input, () => 4);
    expect(act({ action: "pull" })).toMatchObject([{ claim: 1, card: { threadId: sender.id } }]);
    act(ack);
    expect(act({ action: "pull" })).toEqual([]);
    expect(act({ action: "directory" })).toMatchObject({
      depends: [],
      issued: [],
      coordinates: [],
    });
    expect(f.call(atlas, { action: "pull" })).toEqual([]);
  });
  it("rejects foreign, inactive or nested callers, invalid targets, malformed notes and disabled mail", () => {
    using f = fixture();
    for (const invalid of [
      { ...sender, activeRunId: null },
      { ...sender, archivedAt: sender.createdAt },
      { ...sender, lineage: { ...sender.lineage, sideChat: true } },
      { ...sender, lineage: { ...sender.lineage, workflowStep: true } },
      { ...sender, lineage: { ...sender.lineage, relationshipToParent: "subagent" as const } },
    ])
      expect(() => leaveNote(f.policy, "local", invalid, target, note, () => 1)).toThrow();
    for (const invalid of [
      null,
      sender,
      { ...target, projectId: sender.projectId },
      { ...target, settledAt: target.createdAt },
    ])
      expect(() => leaveNote(f.policy, "local", sender, invalid, note, () => 1)).toThrow();
    for (const invalid of [
      { ...note, request: "note:1" },
      { ...note, text: " " },
      { ...note, text: "x".repeat(4097) },
    ])
      expect(() => leaveNote(f.policy, "local", sender, target, invalid, () => 1)).toThrow();
    expect(() => leaveNote(f.policy, "remote", sender, target, note, () => 1)).toThrow();
    expect(() =>
      leaveNote(
        { ...f.policy, pilot: { ...pilot, mailbox: false } },
        "local",
        sender,
        target,
        note,
        () => 1,
      ),
    ).toThrow();
    expect(() => leaveNote(f.policy, "local", target, target, note, () => 1)).toThrow();
    expect(f.call(source, { action: "pull" })).toEqual([]);
  });
});

describe("Captain pilot", () => {
  it("rotates beyond the active limit without recycling a thread or handle", () => {
    using f = fixture();
    let current: CaptainPilot = { ...pilot, roster: [source] };
    for (let i = 0; i < 105; i++) {
      const prior = current.roster[0]!;
      const next = { name: "owner-" + i, captain: "thread-" + i, project: "s" };
      const before = { ...current, roster: [prior, next] };
      Captain.transaction(Captain.live(before, f.policy.database)!, () => undefined);
      current = decodePilot(handOffCaptain(before, prior.captain, next.captain)!);
      expect(validActiveRosterChange(before, current)).toBe(true);
    }
    const p = Captain.live(current, f.policy.database)!;
    expect(current.roster).toHaveLength(1);
    expect(Captain.handles(current.roster[0]!)).toHaveLength(106);
    expect(() => Captain.actor(p, "local", { id: "src", projectId: "s" })).toThrow();
    expect(() => Captain.transaction(p, () => undefined)).not.toThrow();
    expect(isPilot({ ...current, roster: [...current.roster, source] })).toBe(false);
  });
  it("moves open and claimed work, reminders and replies to one registered successor", () => {
    using f = fixture();
    const next = { name: "next", captain: "next-thread", project: "s" };
    const before = { ...pilot, roster: [source, atlas, next] };
    const origin = Captain.live(before, f.policy.database)!;
    const client = { id: next.captain, projectId: "s" };
    const job = { id: "job", projectId: "s", captainId: "src", tags: ["owner:source"] };
    const result = { captain: "src", worker: "job", run: "done", status: "completed" };
    f.ask();
    f.call(source, { action: "pull" });
    deliverWorkerResults(origin, [result], 1);
    const after = handOffCaptain(before, source.captain, next.captain)!;
    const p = Captain.live(decodePilot(after), f.policy.database)!;
    const act = (input: typeof MailInput.Type) => mail(p, "local", client, input, () => 64);
    expect(activeBinding(after, job)?.captain).toBe(next.captain);
    expect(activeBinding(after, { ...job, captainId: undefined })).toBeUndefined();
    expect(() =>
      mail(p, "local", { id: "src", projectId: "s" }, { action: "pull" }, () => 61),
    ).toThrow();
    expect(() =>
      Captain.authorizeTag(p, { id: "src", projectId: "s" }, job, "action:test", true),
    ).toThrow();
    Captain.authorizeTag(p, client, job, "action:test", true);
    expect(act({ action: "directory" })).toMatchObject({ you: "next", inherited: ["source"] });
    const notice = Captain.reserve(p, next.name, "idle", 62)!;
    expect(Captain.reminderCurrent(p, next.captain, "idle", notice, 63)).toBe(true);
    expect(act({ action: "pull" })).toHaveLength(2);
    act({ action: "answer", request: "one", text: "73", claim: 1 });
    act({
      action: "ack",
      request: "worker:3:job:done",
      digest: "done",
      claim: 1,
      text: "verified",
    });
    expect(f.call(atlas, { action: "pull" }, 65)).toMatchObject([{ card: { reply: "73" } }]);
    deliverWorkerResults(p, [result, { ...result, run: "later" }], 66);
    expect(
      mail(Captain.live(after, f.policy.database)!, "local", client, { action: "pull" }, () => 67),
    ).toMatchObject([{ card: { run: "later" } }]);
  });
  it("rejects cross-project, recycled, ambiguous or invented predecessors and flattens repeated handoffs", () => {
    using f = fixture();
    f.ask();
    const next = { name: "next", captain: "next-thread", project: "s" };
    const last = { name: "last", captain: "last-thread", project: "s" };
    const before = { ...pilot, roster: [source, atlas, next, last] };
    const once = handOffCaptain(before, "src", next.captain)!;
    expect(handOffCaptain(before, "src", "atl")).toBeUndefined();
    expect(handOffCaptain(before, "src", "src")).toBeUndefined();
    expect(handOffCaptain(once, "src", last.captain)).toBeUndefined();
    expect(isPilot({ ...once, roster: [...once.roster, source] })).toBe(false);
    const after = handOffCaptain(once, next.captain, last.captain)!;
    expect(validActiveRosterChange(before, once)).toBe(true);
    expect(validActiveRosterChange(once, after)).toBe(true);
    expect(validActiveRosterChange(once, handOffCaptain(before, next.captain, "src")!)).toBe(false);
    expect(validActiveRosterChange(once, handOffCaptain(before, "src", last.captain)!)).toBe(false);
    expect(validActiveRosterChange(once, before)).toBe(false);
    expect(activeBinding(after, { id: "w", projectId: "s", captainId: "src" })?.captain).toBe(
      last.captain,
    );
    const forged = {
      ...pilot,
      roster: [{ ...next, predecessors: [{ name: "source", captain: "other" }] }],
    };
    expect(() =>
      Captain.transaction(Captain.live(forged, f.policy.database)!, () => null),
    ).toThrow();
  });
  it("keeps notice limits and lets the successor discover and revoke inherited offers", () => {
    using f = fixture();
    f.ask();
    f.call(source, {
      action: "invite",
      topic: "source",
      objective: "check",
      lead: "atlas",
      text: "check",
    });
    for (const i of [1, 2, 3])
      expect(Captain.reserve(f.policy, "source", "old-" + i, i * 301)).toBeDefined();
    const next = { name: "next", captain: "next-thread", project: "s" };
    const before = { ...pilot, roster: [source, atlas, next] };
    Captain.transaction(Captain.live(before, f.policy.database)!, () => null);
    const p = Captain.live(handOffCaptain(before, "src", next.captain), f.policy.database)!;
    expect(Captain.reserve(p, next.name, "new", 1500)).toBeUndefined();
    const act = (input: typeof MailInput.Type) =>
      mail(p, "local", { id: next.captain, projectId: "s" }, input, () => 1501);
    expect(act({ action: "directory" })).toMatchObject({
      issued: [{ id: "check", topic: "source", lead: "atlas", state: "offered" }],
    });
    act({ action: "revoke", topic: "source", objective: "check" });
    expect(act({ action: "directory" })).toMatchObject({ issued: [] });
  });
  it("requires fresh successor review for a sealed inherited result", () => {
    using f = fixture();
    const next = { name: "next", captain: "next-thread", project: "s" };
    const before = { ...pilot, roster: [source, atlas, next] };
    const now = DateTime.makeUnsafe(0);
    const digest = "a".repeat(64);
    const job = {
      id: ThreadId.make("job"),
      projectId: "s",
      captainId: "src",
      tags: ["owner:source"],
    };
    const run = makeRun(job.id, RunId.make("done"), now, {
      output: {
        value: { captainOutcome: "delivered", digest },
        submittedAt: DateTime.formatIso(now),
      },
    });
    const topic = "source/measurement";
    mail(
      f.policy,
      "local",
      { id: "src", projectId: "s" },
      { action: "publish", worker: job.id, topic, digest, text: "checked" },
      () => 1,
      { thread: job, runs: [run] },
    );
    f.call(source, { action: "seal", topic });
    Captain.releasable(f.policy, job, [run]);
    const p = Captain.live(handOffCaptain(before, "src", next.captain), f.policy.database)!;
    expect(() => Captain.releasable(p, job, [run])).toThrow(/successor/);
    mail(p, "local", { id: next.captain, projectId: "s" }, { action: "seal", topic }, () => 2);
    Captain.releasable(p, job, [run]);
    expect(() => Captain.releasable(p, job, [{ ...run, id: RunId.make("different") }])).toThrow();
  });
  it("notifies once per failing PR after result ack, even after restart and handoff", () => {
    using f = fixture();
    const result = { worker: "job", captain: source.captain, run: "1", status: "completed" };
    const sync = (failed: string[], now: number, unconfirmed: string[] = []) =>
      deliverWorkerResults(
        { ...f.policy },
        [
          result,
          { worker: result.worker, captain: result.captain, failed, unconfirmed, closed: 0 },
        ],
        now,
      );
    sync([], 1);
    expect(f.call(source, { action: "pull" }, 2)).toMatchObject([
      { card: { request: "worker:3:job:1" } },
    ]);
    f.call(
      source,
      { action: "ack", request: "worker:3:job:1", digest: "1", claim: 1, text: "verified" },
      3,
    );
    const a = "github.com/example/server#1",
      b = "github.com/example/app#2";
    sync([a], 4);
    sync([], 5, [a]);
    expect(f.call(atlas, { action: "pull" }, 6)).toEqual([]);
    const card = {
      kind: "failed-ci",
      worker: "job",
      environmentId: "local",
      pullRequest: a,
      request: "ci:1",
    };
    expect(f.call(source, { action: "pull" }, 6)).toMatchObject([{ claim: 1, card }]);
    expect(() => f.call(atlas, { action: "ack", request: "ci:1", claim: 1 }, 7)).toThrow();
    f.call(source, { action: "ack", request: "ci:1", claim: 1 }, 7);
    sync([b], 8, [a]);
    sync([a, b], 8);
    expect(f.call(source, { action: "pull" }, 9)).toMatchObject([{ card: { pullRequest: b } }]);
    sync([], 10);
    expect(f.call(source, { action: "pull" }, 11)).toEqual([]);
    sync([a], 12);
    const next = { name: "next", captain: "other", project: source.project };
    const p = Captain.live(
      handOffCaptain({ ...pilot, roster: [source, atlas, next] }, source.captain, next.captain)!,
      f.policy.database,
    )!;
    deliverWorkerResults(
      p,
      [{ worker: result.worker, captain: result.captain, closed: 0, failed: [a] }],
      13,
    );
    const call = (input: typeof MailInput.Type) =>
      mail(p, "local", { id: next.captain, projectId: next.project }, input, () => 14);
    expect(call({ action: "pull" })).toMatchObject([{ card: { ...card, request: "ci:3" } }]);
    call({ action: "ack", request: "ci:3", claim: 1 });
    expect(call({ action: "pull" })).toEqual([]);
  });

  it("binds CI observations to a paired worker and ignores old peer omissions", () => {
    using f = fixture();
    Captain.reserveLinkedLaunch(f.policy, "peer", "ticket", "src", "pair");
    const remote = { environment: "peer", ticket: "ticket", pairedAt: "pair" };
    const row = {
      captain: "src",
      worker: "job",
      remote,
      closed: 0 as const,
      failed: ["github.com/example/app#2"],
    };
    deliverWorkerResults(f.policy, [{ ...row, remote: { ...remote, pairedAt: "old" } }], 1);
    expect(f.call(source, { action: "pull" }, 2)).toEqual([]);
    deliverWorkerResults(
      f.policy,
      [
        row,
        { ...row, worker: "impostor" },
        { ...row, failed: undefined },
        { ...row, failed: [], unconfirmed: row.failed },
      ],
      3,
    );
    expect(f.call(source, { action: "pull" }, 4)).toMatchObject([
      { card: { kind: "failed-ci", worker: "job", environmentId: "peer" } },
    ]);
    deliverWorkerResults(f.policy, [{ ...row, closed: 1 }], 5);
    expect(f.call(source, { action: "pull" }, 6)).toEqual([]);
  });

  it("reconciles one result per worker run, across restart and without peer access", () => {
    using f = fixture();
    const result = { captain: "src", worker: "other-project", run: "run:1", status: "completed" };
    deliverWorkerResults(f.policy, [result, result], 1);
    deliverWorkerResults({ ...f.policy }, [result], 2);
    expect(f.call(atlas, { action: "pull" })).toEqual([]);
    expect(Captain.reserve(f.policy, "source", "idle", 60)).toBeUndefined();
    expect(Captain.reserve(f.policy, "source", "idle", 61)).toBeDefined();
    const items = f.call(source, { action: "pull" }, 62);
    expect(items).toMatchObject([
      { card: { worker: result.worker, run: "run:1", status: "completed" }, claim: 1 },
    ]);
    expect(items).toHaveLength(1);
    const ack = {
      action: "ack" as const,
      request: "worker:13:other-project:run:1",
      digest: "run:1",
      claim: 1,
      text: "checked output",
    };
    expect(() => f.call(atlas, ack, 63)).toThrow();
    expect(() => f.call(source, { ...ack, digest: "run:2" }, 63)).toThrow();
    expect(f.call(source, ack, 63)).toEqual({ recorded: true });
    deliverWorkerResults(f.policy, [result, { ...result, run: "run:2", status: "failed" }], 64);
    expect(f.call(source, { action: "pull" }, 65)).toMatchObject([
      { card: { run: "run:2", status: "failed" } },
    ]);
  });
  it("validates the launch ticket and keeps duplicate worker and run IDs separate across machines", () => {
    using f = fixture();
    const local = { captain: "src", worker: "worker", run: "done", status: "completed" };
    Captain.reserveLinkedLaunch(f.policy, "box", "ticket", "src", "original");
    Captain.reserveLinkedLaunch(f.policy, "box", "ticket", "src", "original");
    expect(() => Captain.reserveLinkedLaunch(f.policy, "box", "ticket", "src", "new")).toThrow(
      /Conflicting/,
    );
    expect(() => Captain.reserveLinkedLaunch(f.policy, "box", "ticket", "atl", "original")).toThrow(
      /Conflicting/,
    );
    const remote = {
      ...local,
      remote: { environment: "box", ticket: "ticket", pairedAt: "original" },
    };
    deliverWorkerResults(
      f.policy,
      [
        { ...remote, captain: "atl" },
        { ...remote, remote: { environment: "unknown", ticket: "ticket", pairedAt: "original" } },
        local,
        remote,
      ],
      1,
    );
    deliverWorkerResults({ ...f.policy }, [remote, { ...remote, worker: "swapped" }], 2);
    expect(f.call(atlas, { action: "pull" })).toEqual([]);
    const items = f.call(source, { action: "pull" }, 3);
    expect(items).toHaveLength(2);
    expect(items).toContainEqual(
      expect.objectContaining({
        card: expect.objectContaining({ worker: "worker", environmentId: "box", run: "done" }),
      }),
    );
    const request = "worker:19:linked:3:box:worker:done";
    expect(
      f.call(
        source,
        { action: "ack", request, claim: 1, digest: "done", text: "checked remote result" },
        4,
      ),
    ).toEqual({ recorded: true });
    deliverWorkerResults(f.policy, [remote], 5);
    expect(f.call(source, { action: "pull" }, 6)).toHaveLength(1);
  });
  it("only lets the real launcher manage a cross-project worker and flag its own decisions", () => {
    using f = fixture();
    const caller = { id: "src", projectId: "s" };
    const worker = {
      id: "worker",
      projectId: "a",
      captainId: "src",
      tags: ["owner:source", "captain:return"],
    };
    expect(activeBinding(pilot, worker)).toBe(source);
    expect(activeBinding(pilot, { ...worker, captainId: undefined })).toBeUndefined();
    Captain.authorizeTag(f.policy, caller, worker, "action:test", true);
    Captain.authorizeTag(f.policy, caller, caller, "action:approve", true);
    expect(() => Captain.authorizeTag(f.policy, caller, caller, "verified:source", true)).toThrow();
    expect(() =>
      Captain.authorizeTag(f.policy, { id: "atl", projectId: "a" }, worker, "action:merge", true),
    ).toThrow();
  });
  it("binds by server thread identity and project even when tags go missing", () => {
    const t = { id: "worker", projectId: "s", captainId: "src" };
    expect(activeBinding(pilot, t)).toBe(source);
    expect(activeBinding(pilot, { ...t, projectId: "a" })).toBeUndefined();
    expect(
      activeBinding(pilot, { id: "worker", projectId: "s", tags: ["owner:source"] }),
    ).toBeUndefined();
    for (const mode of ["observe", "off"] as const) {
      expect(activeBinding({ ...pilot, mode }, t)).toBeUndefined();
      expect(Captain.live({ ...pilot, mode }, "unused")).toBeUndefined();
    }
  });
  it("refuses a reassigned handle, wrong environment and unauthorized calls", () => {
    using f = fixture();
    f.ask();
    const other = { ...source, captain: "replacement" };
    expect(() => f.call(other, { action: "pull" })).toThrow(/registered captain/);
    expect(() => Captain.transaction({ ...f.policy, env: "elsewhere" }, () => null)).toThrow();
    expect(() =>
      Captain.transaction(
        {
          ...f.policy,
          projects: { source: other, atlas },
          pilot: { ...pilot, roster: [other, atlas] },
        },
        () => null,
      ),
    ).toThrow();
    expect(() =>
      Captain.authorizeTag(
        f.policy,
        { id: "atl", projectId: "a" },
        { id: "job", projectId: "s", captainId: "src", tags: ["owner:source"] },
        "scope:small",
        true,
      ),
    ).toThrow();
    expect(f.call(source, { action: "pull" })).toHaveLength(1);
  });
  it("revokes a reserved reminder when mail is picked up and fences expired claims", () => {
    using f = fixture();
    f.ask();
    f.ask();
    const p = f.policy;
    expect(Captain.reserve(p, "source", "run", 60)).toBeUndefined();
    const notice = Captain.reserve(p, "source", "run", 61)!;
    expect(Captain.reminderCurrent(p, "src", "run", notice, 62)).toBe(true);
    expect(
      Captain.reminderCurrent(
        { ...p, pilot: { ...pilot, reminders: false } },
        "src",
        "run",
        notice,
        62,
      ),
    ).toBe(false);
    expect(Captain.reserve(p, "source", "run", 62)).toBeUndefined();
    expect(f.call(source, { action: "pull" }, 64)).toMatchObject([{ claim: 1 }]);
    expect(Captain.reminderCurrent(p, "src", "run", notice, 65)).toBe(false);
    expect(Captain.reserve(p, "source", "after-expiry", 365)).toBeUndefined();
    expect(f.call(source, { action: "pull" }, 365)).toMatchObject([{ claim: 2 }]);
    const answer = { action: "answer" as const, request: "one", text: "73" };
    expect(() => f.call(source, { ...answer, claim: 1 }, 366)).toThrow();
    f.call(source, { ...answer, claim: 2 }, 367);
    expect(f.call(atlas, { action: "pull" }, 368)).toMatchObject([
      { card: { reply: "73", digest: "direct:src" } },
    ]);
    const ack = { action: "ack" as const, request: "one", claim: 1, text: "checked" };
    expect(() => f.call(atlas, { ...ack, digest: "wrong" }, 369)).toThrow();
    f.call(atlas, { ...ack, digest: "direct:src" }, 370);
    expect(f.call(atlas, { action: "pull" }, 371)).toEqual([]);
  });
  it("excludes guard refusals and counts uncertain delivery against the budget", () => {
    using f = fixture();
    f.ask();
    for (let i = 0; i < 7; i++) {
      const id = Captain.reserve(f.policy, "source", "turn-" + i, 61 + i * 301);
      expect(id).toBeDefined();
      Captain.transaction(f.policy, (db) =>
        db
          .prepare("UPDATE notice SET status=? WHERE id=?")
          .run(i < 4 ? "skipped" : "uncertain", id!),
      );
    }
    expect(Captain.reserve(f.policy, "source", "last", 3000)).toBeUndefined();
  });
  it.each(["expired", "revoked"])(
    "withdraws %s coordination evidence before any scheduler tick",
    (terminate) => {
      using f = fixture();
      f.call(source, {
        action: "invite",
        topic: "source",
        objective: "check",
        lead: "atlas",
        text: "check",
      });
      f.call(atlas, { action: "pull" });
      f.call(atlas, { action: "accept", objective: "check", claim: 1 });
      f.call(atlas, {
        action: "ask",
        topic: "source",
        request: "two",
        objective: "check",
        text: "what?",
      });
      f.call(source, { action: "pull" });
      f.call(source, { action: "answer", request: "two", text: "73", claim: 1 });
      if (terminate === "revoked")
        f.call(source, { action: "revoke", topic: "source", objective: "check" });
      const now = terminate === "expired" ? 3601 : 2;
      expect(f.call(atlas, { action: "pull" }, now)).toEqual([]);
      expect(() => f.call(atlas, { action: "inspect", topic: "source" }, now)).toThrow();
      expect(Captain.reserve(f.policy, "atlas", "idle", now + 100)).toBeUndefined();
    },
  );
});
