import { parseScopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { msg, type Msg, useGT, useMessages } from "gt-react";
import {
  AlarmClockIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
  SquarePenIcon,
  UserRoundIcon,
  type LucideIcon,
} from "lucide-react";
import { memo, useLayoutEffect, useRef } from "react";

import { cn } from "~/lib/utils";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useProject, useThreadShell } from "../../state/entities";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import type { SidebarThreadSummary } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { resolveThreadLastVisitedAt } from "../../components/Sidebar.logic";
import { RecentThreadNumberBadge } from "./RecentThreadRowBadge";
import { draftPreview } from "./draftPreview";
import { parseRecentDraftKey } from "./recentThreadsMru";

// The statuses sidebar rows show, with the same icons and colors.
const STATUS_ICONS: Record<string, { icon: LucideIcon; label: Msg|string; className: string }> = {
  working: { icon: CircleDashedIcon, label: msg("Working"), className: "text-info-foreground" },
  waiting: { icon: CircleDotDashedIcon, label: msg("Waiting"), className: "text-muted-foreground" },
  approval: {
    icon: ShieldQuestionIcon,
    label: msg("Approval"),
    className: "text-warning-foreground",
  },
  input: {
    icon: MessageCircleQuestionIcon,
    label: msg("Input"),
    className: "text-indigo-600 dark:text-indigo-300",
  },
  action: {
    icon: CircleAlertIcon,
    label: msg({
      context: "thread status: the agent waits until the user does something outside the thread",
    })`Needs you`,
    className: "text-indigo-600 dark:text-indigo-300",
  },
  request: { icon: UserRoundIcon, label: msg("Request"), className: "text-guest-foreground" },
  limited: { icon: CircleAlertIcon, label: msg("Limited"), className: "text-warning-foreground" },
  failed: { icon: CircleAlertIcon, label: msg("Failed"), className: "text-error-foreground" },
  woke: { icon: AlarmClockIcon, label: msg("Woke"), className: "text-warning-foreground" },
  done: { icon: CircleCheckIcon, label: msg("Done"), className: "text-success-foreground" },
};

function RelativeTime(props: { timestamp: string }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return (
    <span className="text-xs tabular-nums text-secondary-label">
      {formatCompactRelativeTime(props.timestamp, m, Date.parse(`${nowMinute}:00.000Z`))}
    </span>
  );
}

function useThreadStatusKey(thread: SidebarThreadSummary | null, threadKey: string): string | null {
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  if (thread === null) return null;
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const status = resolveThreadListRowStatus({ ...thread, lastVisitedAt });
  if (status !== "ready") return status;
  return hasUnseenCompletion({ ...thread, lastVisitedAt }) ? "done" : null;
}

function StatusOrTime(props: { thread: SidebarThreadSummary; threadKey: string }) {
  const m = useMessages();
  const statusKey = useThreadStatusKey(props.thread, props.threadKey);
  const status = statusKey === null ? undefined : STATUS_ICONS[statusKey];
  if (status === undefined) {
    return <RelativeTime timestamp={props.thread.latestUserMessageAt ?? props.thread.updatedAt} />;
  }
  const Icon = status.icon;
  return (
    <Icon role="img" aria-label={m(status.label)} className={cn("size-3.5", status.className)} />
  );
}

function useRecentDraftTitle(draftId: DraftId | null): string | null {
  const m = useMessages();
  const composer = useComposerDraftStore((state) =>
    draftId === null ? null : (state.draftsByThreadKey[draftId] ?? null),
  );
  return draftId === null ? null : draftPreview(composer, m);
}

function useRecentThread(threadKey: string) {
  const draftId = parseRecentDraftKey(threadKey);
  const thread = useThreadShell(parseScopedThreadKey(threadKey));
  const draft = useComposerDraftStore((state) =>
    draftId === null ? null : state.getDraftSession(draftId),
  );
  const draftTitle = useRecentDraftTitle(draftId);
  const owner = thread ?? draft;
  const project = useProject(
    owner === null ? null : scopeProjectRef(owner.environmentId, owner.projectId),
  );
  return { thread, project, title: thread?.title ?? (draft === null ? null : draftTitle) };
}

function RecentThreadStatus(props: { thread: SidebarThreadSummary | null; threadKey: string }) {
  const gt = useGT();
  return props.thread === null ? (
    <SquarePenIcon
      role="img"
      aria-label={gt`Unsent draft`}
      className="size-3.5 text-warning-foreground"
    />
  ) : (
    <StatusOrTime thread={props.thread} threadKey={props.threadKey} />
  );
}

/** Keeps the selected row of a scrolling list in view as the selection moves. */
function useScrollIntoViewWhenSelected(selected: boolean) {
  const ref = useRef<HTMLLIElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the newly selected row into view after the selection moves
  useLayoutEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  return ref;
}

/** One line in the header popover: number, project icon, title, project, status or time. */
export const RecentThreadListRow = memo(function RecentThreadListRow(props: {
  threadKey: string;
  index: number;
  selected: boolean;
}) {
  const { thread, project, title } = useRecentThread(props.threadKey);
  const ref = useScrollIntoViewWhenSelected(props.selected);
  if (title === null) return null;
  return (
    <li
      ref={ref}
      role="option"
      aria-selected={props.selected}
      data-recent-switch-commit={props.threadKey}
      className={cn(
        "flex h-7.5 cursor-pointer items-center gap-2 rounded-md px-2 text-sm whitespace-nowrap",
        props.selected
          ? "bg-foreground/[0.09] text-foreground"
          : "text-foreground/90 hover:bg-foreground/[0.05]",
      )}
    >
      <RecentThreadNumberBadge number={props.index + 1} selected={props.selected} />
      {project ? <ProjectFavicon project={project} className="size-4 shrink-0" /> : null}
      <span className="min-w-0 flex-[0_1_auto] truncate">{title}</span>
      {project ? (
        <span className="min-w-12 max-w-[34%] flex-[0_1_auto] truncate text-xs text-muted-foreground/70">
          {project.title}
        </span>
      ) : null}
      <span className="ml-auto inline-flex shrink-0 items-center pl-3">
        <RecentThreadStatus thread={thread} threadKey={props.threadKey} />
      </span>
    </li>
  );
});

/** A two-line row in the slide-in panel shown while the sidebar is collapsed. */
export const RecentThreadPanelRow = memo(function RecentThreadPanelRow(props: {
  threadKey: string;
  index: number;
  selected: boolean;
}) {
  const { thread, project, title } = useRecentThread(props.threadKey);
  const ref = useScrollIntoViewWhenSelected(props.selected);
  if (title === null) return null;
  return (
    <li
      ref={ref}
      role="option"
      aria-selected={props.selected}
      data-recent-switch-commit={props.threadKey}
      className={cn(
        "relative flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5",
        props.selected
          ? "bg-primary/20 text-sidebar-foreground ring-1 ring-inset ring-primary/70"
          : "opacity-50 hover:opacity-80",
      )}
    >
      <RecentThreadNumberBadge number={props.index + 1} selected={props.selected} />
      {project ? <ProjectFavicon project={project} className="size-4 shrink-0" /> : null}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium text-foreground">{title}</span>
        {project ? (
          <span className="truncate text-xs text-secondary-label">{project.title}</span>
        ) : null}
      </span>
      <span className="inline-flex shrink-0 items-center">
        <RecentThreadStatus thread={thread} threadKey={props.threadKey} />
      </span>
    </li>
  );
});

/** The title shown in the folded chip. */
export function useRecentThreadTitle(threadKey: string | null): string {
  const thread = useThreadShell(threadKey === null ? null : parseScopedThreadKey(threadKey));
  const draftTitle = useRecentDraftTitle(
    threadKey === null ? null : parseRecentDraftKey(threadKey),
  );
  return thread?.title ?? draftTitle ?? "";
}
