import { isElementOfAnyWindow } from "../lib/ownerWindow";

// Match physical keys because Option changes event.key on macOS.
// Instance IDs keep planner accounts and direct Gemini out of the rotation.
const favorites = new Map([
  ["KeyA", { instanceId: "codex", model: "gpt-6.3-astra" }],
  ["KeyS", { instanceId: "codex", model: "gpt-6.2-sol" }],
  ["KeyO", { instanceId: "claudeAgent", model: "claude-opus-5-6" }],
  ["KeyN", { instanceId: "antigravity-proxy", model: "gemini-4-neon" }],
]);

export function composerFavorite(event: KeyboardEvent) {
  if (
    !event.ctrlKey ||
    !event.altKey ||
    !event.shiftKey ||
    event.metaKey ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.defaultPrevented ||
    !isElementOfAnyWindow(event.target) ||
    !event.target.closest('[data-testid="composer-editor"]') ||
    event.target.closest("[data-side-chat-pane]")
  )
    return;
  return favorites.get(event.code);
}
