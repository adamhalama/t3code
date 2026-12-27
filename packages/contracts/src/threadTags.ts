import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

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
        ).check(Schema.isMaxLength(100)),
      ),
      name: CaptainSlug,
      project: Schema.NonEmptyString,
      captain: Schema.NonEmptyString,
    }),
  ).check(
    Schema.isMaxLength(100),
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
  return before.roster.every((old) => {
    const current = after.roster.find((r) => representsCaptain(r, old.captain));
    if (
      !current ||
      current.project !== old.project ||
      !before.roster.some(
        (r) =>
          r.captain === current.captain && r.name === current.name && r.project === current.project,
      )
    )
      return false;
    const family = [current, ...(current.predecessors ?? [])];
    return [old, ...(old.predecessors ?? [])].every((member) =>
      family.some((r) => r.name === member.name && r.captain === member.captain),
    );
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
  if (predecessors.length > 100) return;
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
