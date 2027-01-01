import {
  captainHealthLines,
  type CaptainHealthPanel,
} from "@t3tools/client-runtime/state/captainPlacement";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import type { OpenThread } from "./HostPressurePill";

const dot = {
  urgent: "bg-danger-foreground",
  routine: "bg-foreground-muted",
  warning: "bg-warning-foreground",
  unknown: "bg-foreground-muted",
  healthy: "bg-adaptive-emerald-600-400",
};

export function CaptainHealth({
  panel,
  onOpenThread,
}: {
  readonly panel: CaptainHealthPanel | null;
  readonly onOpenThread: OpenThread;
}) {
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  if (!panel) return null;
  return (
    <View className="px-5">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        className="min-h-[44px] flex-row items-center gap-2 py-2 active:opacity-70"
      >
        <View className={`size-2 rounded-full ${dot[panel.status]}`} />
        <AppText textRole="label" className="flex-1">
          {panel.label}
        </AppText>
        <SymbolView
          name={expanded ? "chevron.down" : "chevron.right"}
          size={12}
          tintColorClassName="accent-icon-muted"
        />
      </Pressable>
      {expanded ? (
        <View className="pb-2 pl-4">
          {captainHealthLines(panel, detail).map(
            ({ key, title, toggle, target, warning, nested }) => {
              const text = (
                <AppText
                  textRole="footnote"
                  className={
                    warning
                      ? "text-warning-foreground"
                      : target || toggle
                        ? "text-foreground"
                        : "text-foreground-muted"
                  }
                  numberOfLines={target ? 2 : undefined}
                >
                  {title}
                </AppText>
              );
              return target || toggle ? (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityState={toggle ? { expanded: detail === toggle } : {}}
                  onPress={() =>
                    target
                      ? onOpenThread(target)
                      : setDetail(detail === toggle ? null : (toggle ?? null))
                  }
                  className="min-h-[44px] flex-row items-center justify-between gap-2 py-2 active:opacity-70"
                >
                  <View className={nested ? "flex-1 pl-3" : "flex-1"}>{text}</View>
                  <SymbolView
                    name={detail === toggle ? "chevron.down" : "chevron.right"}
                    size={12}
                    tintColorClassName="accent-icon-muted"
                  />
                </Pressable>
              ) : (
                <View key={key} className={nested ? "py-1 pl-3" : "py-1"}>
                  {text}
                </View>
              );
            },
          )}
        </View>
      ) : null}
    </View>
  );
}
