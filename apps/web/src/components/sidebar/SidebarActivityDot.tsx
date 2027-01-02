import { cn } from "~/lib/utils";

/** Filled while an agent runs and a ring otherwise, so the two differ without color. */
export function SidebarActivityDot(props: { live: boolean }) {
  return (
    <span
      aria-hidden
      data-activity={props.live ? "live" : "idle"}
      className={cn(
        "block size-2 shrink-0 rounded-full",
        props.live
          ? // The border alone fills the dot, so forced colors keep it solid.
            "border-4 border-info"
          : "border border-sidebar-muted-foreground/80 bg-sidebar",
      )}
    />
  );
}
