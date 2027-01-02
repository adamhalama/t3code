import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Tags match by exact spelling and case after trimming. */
export const ThreadTag = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.makeFilter((value) =>
    /[\p{Cc}]/u.test(value) ? "A thread tag must be a single line of text." : true,
  ),
);
export type ThreadTag = typeof ThreadTag.Type;

/** Tags read back from storage or a peer. Lenient so a later tag rule never fails a whole thread. */
export const StoredThreadTags = Schema.Array(Schema.String).pipe(
  Schema.catchDecoding(() => Effect.succeedSome([])),
);

// fork: off-page settled planners and loaded shells use the same environment filter.
export function hiddenThreadTags(
  settings: {
    readonly hideTaggedThreads: boolean;
    readonly hiddenThreadTags: readonly string[];
  } | null,
) {
  if (!settings?.hideTaggedThreads) return null;
  // Tags are trimmed on write; trim hand-edited entries so " private" still matches.
  const tags = settings.hiddenThreadTags.map((tag) => tag.trim()).filter((tag) => tag !== "");
  return tags.length > 0 ? tags : null;
}

// fork: these namespaces describe the captain roster. Other tags retain their original semantics.
export const CaptainSlug = TrimmedNonEmptyString.check(
  Schema.makeFilter((value) =>
    /^[a-z0-9][a-z0-9_-]{0,47}$/.test(value) ? true : "Invalid captain name.",
  ),
);
const captainPrefix = /^(?:owner|watch|verified|release|action|scope):/;
const captainMember = /^(?:owner|watch|verified|release):[a-z0-9][a-z0-9_-]{0,47}$/;
export function isCaptainTag(tag: string): boolean {
  return (
    captainMember.test(tag) ||
    /^action:(?:test|merge|review|unblock|approve|inspect)$/.test(tag) ||
    /^scope:(?:small|exploration)$/.test(tag)
  );
}

export const hasCaptainPrefix = (tag: string) => captainPrefix.test(tag);
export const isCaptainReceipt = (tag: string) =>
  tag.startsWith("verified:") || tag.startsWith("release:");

export function captainRoster(tags: readonly string[]) {
  const values = (prefix: string) =>
    tags.filter((t) => t.startsWith(prefix)).map((t) => t.slice(prefix.length));
  const owners = values("owner:");
  const owner = owners[0];
  const watchers = values("watch:");
  const actions = values("action:");
  const scopes = values("scope:");
  const members = new Set([owner, ...watchers]);
  const valid =
    owners.length === 1 &&
    !!owner &&
    !watchers.includes(owner) &&
    scopes.length <= 1 &&
    tags.every((t) => !hasCaptainPrefix(t) || isCaptainTag(t)) &&
    values("verified:").every((id) => id === owner) &&
    values("release:").every((id) => members.has(id));
  const verified = valid && tags.includes(`verified:${owner}`);
  const finished =
    verified &&
    scopes.length === 1 &&
    actions.length === 0 &&
    [...members].every((id) => tags.includes(`release:${id}`));
  return { owner, watchers, actions, valid, verified, finished };
}

// Only current registrations consume slots. Settled threads and inherited identities
// remain addressable so reopening and late receipts never need a new binding.
export const ACTIVE_CAPTAIN_LIMIT = 100;
export const SettledCaptain = Schema.Struct({
  captain: Schema.NonEmptyString,
  projectId: Schema.optionalKey(ProjectId),
  // An empty title keeps counts and handoff available without a link to a hidden or deleted thread.
  title: Schema.String,
  workers: Schema.Int,
  linked: Schema.Int,
  mail: Schema.Int,
  requests: Schema.Int,
});
export type SettledCaptain = typeof SettledCaptain.Type;

// A captain is a particular thread on one server. Names are display handles only.
export const CaptainPilot = Schema.Struct({
  mode: Schema.Literals(["off", "observe", "active"]),
  mailbox: Schema.Boolean,
  reminders: Schema.Boolean,
  sidebar: Schema.Boolean,
  settlement: Schema.Boolean,
  automatic: Schema.optionalKey(Schema.Boolean),
  explicitReview: Schema.optionalKey(Schema.Boolean),
  focus: Schema.optionalKey(Schema.Boolean),
  focusLinked: Schema.optionalKey(Schema.Boolean),
  followUps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        thread: Schema.NonEmptyString,
        run: Schema.NonEmptyString,
        action: Schema.Literals(["Test", "Review", "Decide", "Merge", "Unblock"]),
      }),
    ),
  ),
  roster: Schema.Array(
    Schema.Struct({
      automatic: Schema.optionalKey(Schema.Boolean),
      // Historical handles stay pinned to the original thread in the mailbox.
      predecessors: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: CaptainSlug,
            captain: Schema.NonEmptyString,
          }),
        ),
      ),
      name: CaptainSlug,
      project: Schema.NonEmptyString,
      captain: Schema.NonEmptyString,
    }),
  ).check(
    Schema.makeFilter((rows) => {
      const all = rows.flatMap((r) => [r, ...(r.predecessors ?? [])]);
      return (
        (new Set(all.map((r) => r.name)).size === all.length &&
          new Set(all.map((r) => r.captain)).size === all.length) ||
        "Duplicate captain name or thread."
      );
    }),
  ),
});
export type CaptainPilot = typeof CaptainPilot.Type;
export const PILOT_OFF: CaptainPilot = {
  mode: "off",
  mailbox: false,
  reminders: false,
  sidebar: false,
  settlement: false,
  roster: [],
};
export type CaptainBinding = CaptainPilot["roster"][number];
export function representsCaptain(row: CaptainBinding, id: string | undefined) {
  return row.captain === id || !!row.predecessors?.some((prior) => prior.captain === id);
}

// While active, a transfer can only merge complete existing families into a
// current primary. A stale inverse transfer must never revive a predecessor.
export function validActiveRosterChange(before: CaptainPilot, after: CaptainPilot) {
  const editing = before.mode !== "active" || after.mode !== "active";
  const primaries = new Map(before.roster.map((row) => [row.captain, row]));
  const owners = new Map<string, { current: CaptainBinding; name: string }>();
  for (const current of after.roster) {
    for (const member of [current, ...(current.predecessors ?? [])]) {
      owners.set(member.captain, { current, name: member.name });
    }
  }
  return before.roster.every((old) => {
    // Pausing permits ordinary roster edits, never undoing a transfer.
    if (editing && !old.predecessors?.length) return true;
    const current = owners.get(old.captain)?.current;
    if (!current || current.project !== old.project) return false;
    const primary = primaries.get(current.captain);
    if (primary?.name !== current.name || primary.project !== current.project) return false;
    return [old, ...(old.predecessors ?? [])].every((member) => {
      const owner = owners.get(member.captain);
      return owner?.current === current && owner.name === member.name;
    });
  });
}

export function handOffCaptain(
  p: CaptainPilot,
  from: string,
  to: string,
): CaptainPilot | undefined {
  const prior = p.roster.find((r) => r.captain === from);
  const next = p.roster.find((r) => r.captain === to);
  if (!prior || !next || prior === next || prior.project !== next.project) return;
  const predecessors = [
    ...(next.predecessors ?? []),
    { name: prior.name, captain: prior.captain },
    ...(prior.predecessors ?? []),
  ];

  return {
    ...p,
    roster: p.roster
      .filter((r) => r !== prior)
      .map((r) => (r === next ? { ...r, predecessors } : r)),
  };
}

export type PilotThread = {
  linkedCaptain?: unknown;
  id: string;
  projectId: string;
  captainId?: string | undefined;
  tags?: readonly string[] | undefined;
};
export function captainBinding(p: CaptainPilot | undefined, t: PilotThread) {
  if (t.linkedCaptain) return undefined;
  return p?.roster.find(
    (r) =>
      (r.project === t.projectId && r.captain === t.id) ||
      (representsCaptain(r, t.captainId) &&
        (r.project === t.projectId || t.tags?.includes("captain:return"))),
  );
}
export function activeBinding(p: CaptainPilot | undefined, t: PilotThread) {
  return p?.mode === "active" ? captainBinding(p, t) : undefined;
}

// Monitoring is an operator opt-in, independent of delivery and settlement.
export const CaptainMonitor = Schema.Struct({
  enabled: Schema.Boolean,
  auditProject: Schema.optionalKey(Schema.NonEmptyString),
});
export const CaptainFeedback = Schema.Struct({
  thread: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
  section: Schema.NonEmptyString.check(Schema.isMaxLength(48)),
  reason: Schema.NonEmptyString.check(Schema.isMaxLength(48)),
});
export type CaptainFeedback = typeof CaptainFeedback.Type;
export const CaptainIssueKind = Schema.Literals([
  "missing-result",
  "missing-planner",
  "settlement",
  "unread",
  "uncertain",
  "stale-worker",
  "missing-owner",
  "unassigned",
  "failed-ci",
  "settled-open-pr",
  "offline",
  "unavailable",
  "misplaced",
]);
export type CaptainIssueKind = typeof CaptainIssueKind.Type;
export const CaptainHealth = Schema.Struct({
  checkedAt: Schema.Int,
  since: Schema.Int,
  planners: Schema.Int,
  workers: Schema.Int,
  results: Schema.Int,
  archived: Schema.Int,
  notices: Schema.Int,
  feedback: Schema.Int,
  auditFailed: Schema.Boolean,
  issues: Schema.Array(
    Schema.Struct({
      kind: CaptainIssueKind,
      thread: Schema.optionalKey(Schema.NonEmptyString),
      count: Schema.Int,
    }),
  ),
});
export type CaptainHealth = typeof CaptainHealth.Type;

export function isCaptainAudit(source?: {
  readonly id?: string;
  readonly createdBy?: string;
  readonly creationSource?: string;
}) {
  return (
    source?.createdBy === "system" &&
    source.creationSource === "server" &&
    /^captain-audit:\d{4}-\d{2}-\d{2}$/u.test(source.id ?? "")
  );
}
