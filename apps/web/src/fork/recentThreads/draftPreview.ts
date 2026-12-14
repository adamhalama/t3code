import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { msg, part, plural, type M } from "gt-react";
import type { ComposerThreadDraftState } from "../../composerDraftStore";

export function draftPreview(composer: ComposerThreadDraftState | null, resolve: M): string {
  if (composer === null) return resolve(msg("New thread"));
  const prompt = assistantCitationsToPlainText(
    composerFileLinksToPlainText(
      replaceComposerContextReferences(composer.prompt, (occurrence) => occurrence.label),
    ),
  )
    .trim()
    .split("\n", 1)[0];
  if (prompt) return prompt;
  // Hydrated images mirror the persisted list; count them only once.
  const count =
    Math.max(composer.images.length, composer.persistedAttachments.length) +
    composer.files.length +
    composer.terminalContexts.length +
    composer.previewAnnotations.length +
    composer.reviewComments.length;
  return count === 0
    ? resolve(msg("New thread"))
    : resolve(
        msg`${plural({ count }, { one: part`${{ count }} attachment`, other: part`${{ count }} attachments` })}`,
      );
}
