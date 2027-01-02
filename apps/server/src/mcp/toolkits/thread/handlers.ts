import { activeBinding, handOffCaptain, isCaptainTag } from "@t3tools/contracts/threadTags";
import { TerminalManager } from "../../../terminal/Manager.ts";
import * as Equal from "effect/Equal";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import { graphemePrefixByCodePoints } from "@t3tools/shared/graphemes";

import * as Captain from "../../../orchestration-v2/CaptainPolicy.ts";
import {
  leaveNote,
  localMailboxThread,
  mail,
  noteRecipient,
} from "../../../orchestration-v2/CaptainMailbox.ts";
import {
  type CommandId,
  type RuntimeRequestId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  dispatchFailure,
  newCommandId,
  readCaller,
  assertSendableThread,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import type * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import { ThreadToolkit } from "./tools.ts";

function cutQueuedText(text: string, limit: number) {
  const kept = graphemePrefixByCodePoints(text, limit);
  return { text: kept, truncated: kept.length < text.length };
}

export function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  return { queuedRunId: run.id, ...cutQueuedText(message.text, limit) };
}
const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

/**
 * Places an agent pin at the top of the Pinned section, as a client pin is placed.
 * Without a key the sidebar sorts the pin below every keyed pin. Ordering is
 * best effort: if the index cannot be read, the pin still lands, keyless.
 */
const topOfPinnedRunKey = Effect.fn("mcp.topOfPinnedRunKey")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "listActiveShellIndex">,
) {
  const index = yield* threads.listActiveShellIndex().pipe(Effect.orElseSucceed(() => null));
  if (index === null) return undefined;
  const pinnedKeys = index.flatMap((entry) => (entry.pinnedAt == null ? [] : [entry.pinOrderKey]));
  return topOfPinnedRunOrderKey(pinnedKeys) ?? undefined;
});

const decodeQuotedQuestionId = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

function unwrapQuotedQuestionId(key: string, questionIds: ReadonlySet<string>): string | undefined {
  if (key.length < 2 || !key.startsWith('"') || !key.endsWith('"')) return undefined;
  const parsed = decodeQuotedQuestionId(key);
  if (Option.isSome(parsed) && questionIds.has(parsed.value)) {
    return parsed.value;
  }
  const stripped = key.slice(1, -1);
  return questionIds.has(stripped) ? stripped : undefined;
}

/**
 * Some MCP tool-call harnesses (such as Antigravity/Gemini) wrap non-identifier object keys
 * like `"0"` or full-sentence question IDs in literal double quotes (`"\"0\""`).
 * When a key does not match a pending question ID directly, unwrap one pair of quotes if doing so
 * unambiguously matches a question ID not already answered directly.
 */
export function normalizeAnswerKeys(
  answers: ProviderUserInputAnswers,
  questionIds: ReadonlySet<string>,
): ProviderUserInputAnswers {
  const remapped = new Map<string, string>();
  const targetCounts = new Map<string, number>();

  for (const key of Object.keys(answers)) {
    if (questionIds.has(key)) continue;
    const unwrapped = unwrapQuotedQuestionId(key, questionIds);
    if (unwrapped === undefined || Object.hasOwn(answers, unwrapped)) continue;
    remapped.set(key, unwrapped);
    targetCounts.set(unwrapped, (targetCounts.get(unwrapped) ?? 0) + 1);
  }

  if (remapped.size === 0) return answers;

  let changed = false;
  const normalized = Object.fromEntries(
    Object.entries(answers).map(([key, value]) => {
      const target = remapped.get(key);
      if (target !== undefined && targetCounts.get(target) === 1) {
        changed = true;
        return [target, value] as const;
      }
      return [key, value] as const;
    }),
  );
  return changed ? normalized : answers;
}

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"], {
    turnItemRequestIds: [input.requestId],
  });
  const request = context.projection.runtimeRequests.find(
    (request) => request.id === input.requestId && request.kind === "user_input",
  );
  const item = context.projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === input.requestId,
  );
  if (request === undefined || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

// The tool is hidden while the setting is off. A call that still arrives is refused here too.
const threadGroupsOn = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.threadGroups === true
      ? Effect.void
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Thread groups is off on this machine. The user can turn it on in its Settings → Labs.",
          }),
        ),
  ),
);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      if (!tasks.some((task) => task.id === input.taskId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const { task, threadId } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus:
          task.lastRunStatus === "succeeded" && (task.lastRunQueued || task.lastRunInProgress)
            ? "running"
            : task.lastRunStatus,
        ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { matches } = yield* threadSearch
        .searchThreads({ ...input, projectId: input.projectId ?? caller?.projectId })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            yield* readThread(targetThreadId);
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const title = firstLineTitle(input.title);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(title === undefined ? {} : { title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) => input.modelSelection === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const {
          projection: { thread },
        } = yield* readThread(input.threadId);
        return {
          threadId: thread.id,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const modelSelection = yield* required(input.modelSelection, "modelSelection");
        const {
          threads,
          projection: { thread },
        } = yield* readThread(input.threadId);
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        yield* refuseAgentModePick({
          callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
          picked: modelSelection.options,
          descriptors: providerOptionDescriptors(
            providers.find((provider) => provider.instanceId === modelSelection.instanceId),
          ),
          held:
            thread.modelSelection.instanceId === modelSelection.instanceId
              ? thread.modelSelection.options
              : undefined,
        });
        const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
        const result = yield* threads
          .dispatch({ type, threadId: thread.id, commandId: yield* newCommandId(), modelSelection })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_pending_request: McpToolAccess.either(
    (input) => input.action !== "respond",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.action === "list") {
          const { projection } = yield* readThread(input.threadId, ["runtimeRequests"], {
            runtimeRequestStatuses: ["pending"],
          });
          return {
            requestIds: projection.runtimeRequests
              .filter((request) => request.kind === "user_input" && request.status === "pending")
              .map((request) => request.id),
          };
        }
        const requestId = yield* required(input.requestId, "requestId");
        const { item } = yield* readQuestion({ threadId: input.threadId, requestId });
        return { requestId, questions: item.questions };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const requestId = yield* required(input.requestId, "requestId");
        const answers = yield* required(input.answers, "answers");
        const answeredBy = McpInvocationContext.callerThread(
          yield* McpInvocationContext.McpInvocationContext,
        );
        const { threads, projection, item } = yield* readQuestion({
          threadId: input.threadId,
          requestId,
        });
        const questionIds = new Set(item.questions.map((question) => question.id));
        const result = yield* threads
          .dispatch({
            type: "runtime-request.respond",
            threadId: projection.thread.id,
            commandId: yield* newCommandId(),
            requestId,
            answers: normalizeAnswerKeys(answers, questionIds),
            createdBy: "agent",
            creationSource: "mcp",
            ...(answeredBy === undefined ? {} : { answeredBy }),
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_captain_mail: McpToolAccess.actsAsCaller((input, activeRunId) =>
    Effect.gen(function* () {
      const { scope, caller, threads } = yield* readCaller();
      const p = Captain.live(scope.captainConfig, scope.captainDatabase);
      if (
        !p?.pilot.mailbox ||
        !caller?.activeRunId ||
        caller.activeRunId !== activeRunId ||
        p.env !== scope.environmentId ||
        scope.client ||
        scope.thread?.subagent ||
        !localMailboxThread(caller)
      )
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "An active local top-level thread and enabled mailbox are required.",
        });
      const registered = activeBinding(p.pilot, caller)?.captain === caller.id;
      if (!registered && input.action !== "directory" && input.action !== "note")
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Active captain required.",
        });
      if (input.action === "handoff") {
        const target = p.pilot.roster.find((r) => r.name === input.lead);
        const successor = target && handOffCaptain(p.pilot, caller.id, target.captain);
        const denied = new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "Choose a different active captain in this project and refresh the directory before handing off.",
        });
        if (
          !target ||
          !successor ||
          scope.client ||
          caller.linkOrigin ||
          caller.captainId ||
          caller.linkedCaptain ||
          caller.lineage.parentThreadId ||
          caller.delegatedFrom ||
          caller.lineage.workflowStep ||
          caller.settledAt
        )
          return yield* denied;
        const thread = yield* threads
          .getThreadShell(ThreadId.make(target.captain))
          .pipe(Effect.mapError(unavailable));
        if (
          !thread ||
          thread.status === "failed" ||
          thread.projectId !== caller.projectId ||
          thread.archivedAt ||
          thread.deletedAt ||
          thread.settledAt ||
          thread.linkOrigin ||
          thread.captainId ||
          thread.linkedCaptain ||
          thread.lineage.parentThreadId ||
          thread.delegatedFrom ||
          thread.lineage.workflowStep
        )
          return yield* denied;
        const service = yield* ServerSettings.ServerSettingsService;
        const saved = yield* service
          .updateSettings({ captainPilot: successor }, (current) =>
            Equal.equals(current.captainPilot, p.pilot),
          )
          .pipe(Effect.mapError(unavailable));
        if (!Equal.equals(saved.captainPilot, successor)) return yield* denied;
        return {
          result: yield* encodeMailbox({ handedOffTo: target.name }).pipe(
            Effect.mapError(unavailable),
          ),
        };
      }
      // fork: resolve only the registered shells, in one snapshot even on large rosters.
      const noteRecipients =
        input.action === "directory"
          ? (yield* threads
              .getShellSnapshot({
                location: "active",
                threadIds: p.pilot.roster.map((row) => ThreadId.make(row.captain)),
              })
              .pipe(Effect.mapError(unavailable))).threads.flatMap(
              (thread) => noteRecipient(p, caller.id, thread) ?? [],
            )
          : [];
      const worker =
        input.action === "publish" && input.worker
          ? (yield* readThread(ThreadId.make(input.worker), ["runs"])).projection
          : undefined;
      const clock = yield* Clock.Clock;
      const service = yield* ServerSettings.ServerSettingsService;
      const write = (sender = caller, recipient: typeof caller | null = null) =>
        service
          .withSettingsSnapshot((current) =>
            Effect.try({
              try: () => {
                Captain.requirePolicy(
                  Equal.equals(current.captainPilot, p.pilot),
                  "Captain roster changed. Refresh and retry.",
                );
                const now = () => clock.currentTimeMillisUnsafe() / 1000;
                if (input.action === "note")
                  return leaveNote(p, scope.environmentId, sender, recipient, input, now);
                if (!registered) return { noteRecipients };
                const result = mail(p, scope.environmentId, caller, input, now, worker);
                if (
                  input.action !== "directory" ||
                  !("captains" in result) ||
                  !Array.isArray(result.captains) ||
                  !Array.isArray(result.topics)
                )
                  return result;
                const visible = new Set([result.you, ...noteRecipients.map((r) => r.lead)]);
                const settled = (current.settledCaptains ?? []).flatMap((row) => {
                  if (!row.workers && !row.linked && !row.mail && !row.requests) return [];
                  const owner = p.pilot.roster.find((r) => r.captain === row.captain);
                  if (!owner || visible.has(owner.name)) return [];
                  visible.add(owner.name);
                  return [{ ...row, lead: owner.name }];
                });
                return {
                  ...result,
                  captains: result.captains.filter((name) => visible.has(name)),
                  topics: result.topics.filter(
                    (t) => t.name !== t.owner || visible.has(String(t.owner)),
                  ),
                  settled,
                  noteRecipients,
                };
              },
              catch: (error) =>
                new OrchestratorMcpFailure({
                  code: "capability_denied",
                  message: Captain.reason(error),
                }),
            }),
          )
          .pipe(Effect.catchTags({ ServerSettingsError: unavailable }));
      if (input.action === "note") {
        const target = p.pilot.roster.find((row) => row.name === input.lead);
        const denied = new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Choose a current planner from directory.",
        });
        if (!target || target.captain === caller.id) return yield* denied;
        const id = ThreadId.make(target.captain);
        const shell = (key: ThreadId) =>
          threads.getThreadShell(key).pipe(Effect.mapError(unavailable));
        // fork: only lock two independent roots, always in the same order, before settings.
        if (!noteRecipient(p, caller.id, yield* shell(id))) return yield* denied;
        const [first, second] =
          caller.id < id ? ([caller.id, id] as const) : ([id, caller.id] as const);
        const value = yield* threads.withThreadLock(
          first,
          threads.withThreadLock(
            second,
            Effect.gen(function* () {
              const recipient = yield* shell(id);
              const sender = yield* shell(caller.id);
              if (!sender || sender.activeRunId !== activeRunId) return yield* denied;
              return yield* write(sender, recipient);
            }),
          ),
        );
        return { result: yield* encodeMailbox(value).pipe(Effect.mapError(unavailable)) };
      }
      const value = yield* write();
      return { result: yield* encodeMailbox(value).pipe(Effect.mapError(unavailable)) };
    }),
  ),
  t3_submit_output: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message: rejectionText(error),
                })
              : unavailable(),
          ),
        );
    }),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { threads, projection: queued } = yield* readThread(input.threadId, ["runs"], {
          runStatuses: ["queued"],
        });
        const messages = yield* threads
          .getMessagesById(
            queued.thread.id,
            queued.runs.map((run) => run.userMessageId),
          )
          .pipe(Effect.mapError(unavailable));
        const projection = { runs: queued.runs, messages: [...messages.values()] };
        if (input.action === "list") {
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          return {
            items: runs.slice(cursor, end).flatMap((run) => {
              const entry = queueEntry(projection, run.id, 1000);
              return entry === undefined ? [] : [entry];
            }),
            nextCursor: end < runs.length ? end : null,
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          queueEntry(projection, queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        const { threads, projection, caller, scope } = yield* readThread(input.threadId);
        yield* assertSendableThread(
          projection.thread,
          caller?.id,
          scope.client,
          scope.captainConfig,
        );
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            // An agent must not turn a person's queued message into a provider sign-out.
            const command = yield* ThreadMessageIntake.withQueuedAttachmentsOnSignOutText({
              type: "queued-run.edit",
              commandId: yield* newCommandId(),
              threadId: projection.thread.id,
              runId,
              text,
            }).pipe(
              Effect.mapError((error) =>
                error._tag === "EnvironmentAuthorizationError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "A queued message cannot be edited into a provider sign-out.",
                    })
                  : dispatchFailure(error),
              ),
            );
            const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence };
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const targetRunId = yield* required(input.targetRunId, "targetRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: runId,
              targetRunId,
            }));
          }
          default:
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.cancel",
              runId,
            }));
        }
      }),
    ),
  ),
  t3_thread_organize: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection, caller, scope } = yield* readThread(input.threadId);
      if (
        (projection.thread.linkedCaptain ||
          activeBinding(scope.captainConfig, projection.thread)) &&
        (input.action === "settle" || input.action === "snooze" || input.action === "archive")
      )
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Managed work needs operator review or verified release.",
        });
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      if (input.action === "review_finish") {
        const { thread } = projection;
        const pilot = scope.captainConfig;
        const at = input.expectedUpdatedAt && DateTime.make(input.expectedUpdatedAt);
        if (!input.threadId || !input.expectedRunId || !at || Option.isNone(at) || !input.reason)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Read the worker first. Supply threadId, expectedRunId, expectedUpdatedAt and a short review reason.",
          });
        const deny = new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a current owning planner can finish this reviewed worker.",
        });
        if (
          pilot?.mode !== "active" ||
          !pilot.mailbox ||
          scope.thread?.subagent ||
          thread.createdBy !== "agent" ||
          thread.archivedAt ||
          thread.settledAt ||
          !Equal.equals(thread.updatedAt, at.value)
        )
          return yield* deny;
        const actor = thread.linkedCaptain
          ? scope.client && !scope.thread && Captain.ownsLinked(thread, scope.client)
            ? { linked: scope.client }
            : undefined
          : caller?.activeRunId &&
              !scope.client &&
              thread.captainId &&
              caller.id !== thread.id &&
              activeBinding(pilot, thread)?.captain === caller.id
            ? { local: { threadId: caller.id, runId: caller.activeRunId } }
            : undefined;
        if (!actor) return yield* deny;
        const terminals = yield* TerminalManager;
        const result = yield* threads
          .dispatch({ ...common, type: "thread.settle", expectedLatestRunId: input.expectedRunId })
          .pipe(
            Effect.provideService(Captain.ReviewFinish, {
              ...actor,
              worker: thread.id,
              terminalBusy: terminals.hasActiveSubprocess({ threadId: thread.id }),
              updatedAt: at.value,
              reason: input.reason,
            }),
            Effect.mapError(dispatchFailure),
          );
        return { sequence: result.sequence };
      }
      const byOwnAgent = caller?.id === projection.thread.id;
      if (input.action === "settle" || (input.action === "archive" && byOwnAgent)) {
        return yield* threads
          .closeThread({ ...common, action: input.action, byOwnAgent })
          .pipe(Effect.mapError(dispatchFailure));
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          command = {
            ...common,
            type: "thread.snooze",
            snoozedUntil: input.snoozedUntil ?? INDEFINITE_SNOOZE_UNTIL,
          };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        case "pin": {
          // Always send a key, as the client does: the reducer ignores it for a
          // thread that is already pinned, and a projection read before this
          // command can be stale if an unpin commits in between.
          const orderKey = yield* topOfPinnedRunKey(threads);
          command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
          break;
        }
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
  t3_thread_group: writesThread((input) =>
    Effect.gen(function* () {
      yield* threadGroupsOn;
      const { threads, projection } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      const current = projection.thread.group ?? null;
      if (input.action === "group" && !input.group) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "group requires `group` with an id and name.",
        });
      }
      // Repeating a call, or renaming the thread's own group, is safe. Moving is the user's call.
      if (input.action === "group" && current !== null && current.id !== input.group?.id) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Thread is already in the group "${current.name}" (${current.id}). Use ungroup first to move it.`,
        });
      }
      const icon =
        input.group?.icon ?? (current?.id === input.group?.id ? current?.icon : undefined);
      const result = yield* threads
        .dispatch(
          input.action === "group" && input.group
            ? {
                ...common,
                type: "thread.group.set",
                group: { ...input.group, ...(icon ? { icon } : {}) },
                expectedGroup: current,
              }
            : { ...common, type: "thread.group.set", group: null },
        )
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
  t3_thread_tag: writesThread((input) =>
    Effect.gen(function* () {
      if (!isCaptainTag(input.tag)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "`tag` must be a triage tag: owner:<slug>, watch:<slug>, action:test|merge|review|unblock|approve|inspect, scope:small|exploration, release:<slug>, or verified:<slug>. A slug matches [a-z0-9][a-z0-9_-]{0,47}.",
        });
      }
      const expectedUpdatedAt = DateTime.make(input.expectedUpdatedAt);
      if (Option.isNone(expectedUpdatedAt)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "`expectedUpdatedAt` must be the thread's `updatedAt` from `t3_thread_list`.",
        });
      }
      const { threads, projection, caller, scope } = yield* readThread(input.threadId);
      if (
        projection.thread.linkedCaptain
          ? !scope.captainConfig?.mailbox ||
            scope.captainConfig.mode !== "active" ||
            !Captain.ownsLinked(projection.thread, scope.client) ||
            !input.tag.startsWith("action:")
          : !activeBinding(scope.captainConfig, projection.thread) ||
            (activeBinding(scope.captainConfig, projection.thread)?.captain !== caller?.id &&
              !(projection.thread.id === caller?.id && input.tag.startsWith("action:"))) ||
            !caller?.activeRunId ||
            scope.thread?.subagent
      )
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Active captain required.",
        });
      const result = yield* threads
        .dispatch({
          type: "thread.tag.set",
          ...(caller?.id === projection.thread.id ? { selfRegistration: true } : {}),
          commandId: yield* newCommandId(),
          threadId: projection.thread.id,
          tag: input.tag,
          tagged: input.action === "add",
          expectedUpdatedAt: DateTime.toUtc(expectedUpdatedAt.value),
        })
        .pipe(
          Effect.provideService(Captain.LinkedActor, scope.client),
          Effect.provideService(Captain.TagActor, caller),
          Effect.mapError(dispatchFailure),
        );
      // The result carries the new updatedAt, so a second tag needs no fresh list.
      const shell = yield* threads
        .getThreadShell(projection.thread.id)
        .pipe(Effect.mapError(unavailable));
      const thread = shell ?? projection.thread;
      return {
        sequence: result.sequence,
        tags: thread.tags ?? [],
        updatedAt: DateTime.formatIso(thread.updatedAt),
      };
    }),
  ),
});

const encodeMailbox = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
