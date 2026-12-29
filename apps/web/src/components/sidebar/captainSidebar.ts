import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { captainPlacement } from "@t3tools/client-runtime/state/captainPlacement";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { adjacentGroupMembers } from "@t3tools/client-runtime/state/thread-groups";
import type { SidebarSection } from "../Sidebar.logic";

export type CaptainPlacementResult = ReturnType<typeof captainPlacement>;
export type CaptainPlacementSection = CaptainPlacementResult["section"];

export interface CaptainActivePartition<T extends EnvironmentThreadShell> {
  readonly attentionThreads: readonly T[];
  readonly inspectThreads: readonly T[];
  readonly personalThreads: readonly T[];
  readonly plannerThreads: readonly T[];
  readonly unassignedThreads: readonly T[];
  readonly managedThreads: readonly T[];
  readonly reasonByThreadKey: ReadonlyMap<string, string>;
  readonly sectionByThreadKey: ReadonlyMap<string, CaptainPlacementSection>;
}

/**
 * Splits active threads into Needs you (`attention`), Inspect (`inspect`), and
 * personal conversations, planners and workers using the shared `captainPlacement` classifier while
 * preserving native grouping and order within each section.
 */
export function partitionActiveThreadsByCaptain<T extends EnvironmentThreadShell>(
  activeThreads: readonly T[],
): CaptainActivePartition<T> {
  const attention: T[] = [];
  const inspect: T[] = [];
  const personal: T[] = [];
  const planners: T[] = [];
  const unassigned: T[] = [];
  const managed: T[] = [];
  const reasonByThreadKey = new Map<string, string>();
  const sectionByThreadKey = new Map<string, CaptainPlacementSection>();

  for (const thread of activeThreads) {
    if (!thread.captainView) {
      attention.push(thread);
      continue;
    }
    const placement = captainPlacement(thread);
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    reasonByThreadKey.set(key, placement.reason);
    sectionByThreadKey.set(key, placement.section);
    switch (placement.section) {
      case "attention":
        attention.push(thread);
        break;
      case "inspect":
        inspect.push(thread);
        break;
      case "personal":
        personal.push(thread);
        break;
      case "unassigned":
        unassigned.push(thread);
        break;
      case "managed":
        if (thread.isCaptain) planners.push(thread);
        else managed.push(thread);
        break;
    }
  }

  return {
    attentionThreads: adjacentGroupMembers(attention, true),
    inspectThreads: adjacentGroupMembers(inspect, true),
    personalThreads: adjacentGroupMembers(personal, true),
    plannerThreads: adjacentGroupMembers(planners, true),
    unassignedThreads: adjacentGroupMembers(unassigned, true),
    managedThreads: adjacentGroupMembers(managed, true),
    reasonByThreadKey,
    sectionByThreadKey,
  };
}

export type CaptainRowStatusIcon = "approval" | "input" | "request" | "failed";

export interface CaptainRowReasonDisplay {
  readonly label: string;
  readonly icon: CaptainRowStatusIcon | null;
  readonly className: string;
  /** True when the reason takes the status slot; false when it renders as a quiet owner pill. */
  readonly replacesStatusSlot: boolean;
}

export function resolveCaptainRowReason(input: {
  readonly section?: SidebarSection | undefined;
  readonly reason: string | null | undefined;
  readonly topStatusIcon: string | null;
  readonly isLimited?: boolean | undefined;
}): CaptainRowReasonDisplay | null {
  const reason = input.reason?.trim();
  if (!reason) return null;

  if (input.section === "active") {
    if (input.topStatusIcon === "connection" || input.isLimited) return null;
    if (reason === "Approve") {
      return {
        label: reason,
        icon: "approval",
        className: "text-warning-foreground",
        replacesStatusSlot: true,
      };
    }
    if (reason === "Unblock") {
      return {
        label: reason,
        icon: "input",
        className: "text-indigo-600 dark:text-indigo-300",
        replacesStatusSlot: true,
      };
    }
    if (reason === "Guest request") {
      return {
        label: reason,
        icon: "request",
        className: "text-guest-foreground",
        replacesStatusSlot: true,
      };
    }
    if (reason === "Review plan") {
      return {
        label: reason,
        icon: "input",
        className: "text-violet-600 dark:text-violet-300",
        replacesStatusSlot: true,
      };
    }
    if (reason === "Failed") {
      return {
        label: reason,
        icon: "failed",
        className: "text-error-foreground",
        replacesStatusSlot: true,
      };
    }
    return {
      label: reason,
      icon: "request",
      className: "text-warning-foreground",
      replacesStatusSlot: true,
    };
  }

  if (input.section === "inspect") {
    if (input.topStatusIcon !== null) return null;
    return {
      label: reason,
      icon: null,
      className:
        reason === "Check ownership"
          ? "text-warning-foreground/85"
          : reason === "Kept active"
            ? "text-sidebar-foreground/75"
            : "text-secondary-label",
      replacesStatusSlot: true,
    };
  }

  if (
    input.section === "managed" ||
    input.section === "unassigned" ||
    input.section === "planners"
  ) {
    return {
      label: reason,
      icon: null,
      className: "text-sidebar-muted-foreground",
      replacesStatusSlot: false,
    };
  }

  return null;
}
