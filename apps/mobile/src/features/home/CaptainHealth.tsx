import type { CaptainHealthRow } from "@t3tools/client-runtime/state/captainPlacement";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import type { OpenThread } from "./HostPressurePill";

const dot = {
  urgent: "bg-danger-foreground",
  warning: "bg-warning-foreground",
  unknown: "bg-foreground-muted",
  healthy: "bg-adaptive-emerald-600-400",
};

export function CaptainHealth({
  row,
  onOpenThread,
}: {
  readonly row: CaptainHealthRow;
  readonly onOpenThread: OpenThread;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <View className="px-5">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        className="min-h-[44px] flex-row items-center gap-2 py-2 active:opacity-70"
      >
        <View className={`size-2 rounded-full ${dot[row.status]}`} />
        <AppText textRole="label" className="flex-1">
          {row.label} · {row.environmentLabel}
        </AppText>
        <SymbolView
          name={expanded ? "chevron.down" : "chevron.right"}
          size={12}
          tintColorClassName="accent-icon-muted"
        />
      </Pressable>
      {expanded ? (
        <View className="pb-2 pl-4">
          <AppText textRole="footnote" className="text-foreground-muted">
            {row.detail}
          </AppText>
          {row.issues.map(({ label, count, thread, key }) => {
            const title = count > 1 ? `${label} × ${count}` : label;
            return thread ? (
              <Pressable
                key={key}
                accessibilityRole="button"
                onPress={() =>
                  onOpenThread({ environmentId: row.environmentId, threadId: thread.id })
                }
                className="min-h-[44px] flex-row items-center gap-2 py-2 active:opacity-70"
              >
                <AppText textRole="footnote" className="flex-1" numberOfLines={2}>
                  {title} · {thread.title}
                </AppText>
                <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
              </Pressable>
            ) : (
              <AppText key={key} textRole="footnote" className="pt-2">
                {title}
              </AppText>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}
