import { toast } from "nsh-shadcn";

import type { EnvironmentId, ThreadId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { describeError, dispatchChecked } from "./logic";

export const ARCHIVE_UNDO_TOAST_DURATION_MS = 5000;

export interface ShowThreadArchivedUndoToastInput {
  readonly registry: ClientRegistry;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
}

/**
 * Displays a unified Archive confirmation toast with an Undo action that restores
 * the thread via `threadUnarchive` even if its originating row has unmounted.
 */
export function showThreadArchivedUndoToast(
  input: ShowThreadArchivedUndoToastInput,
): number {
  const { registry, environmentId, threadId, title } = input;
  const label = title.trim() !== "" ? title : "thread";
  return toast(`Archived “${label}”`, {
    duration: ARCHIVE_UNDO_TOAST_DURATION_MS,
    action: {
      label: "Undo",
      onClick: () => {
        void dispatchChecked(registry, environmentId, {
          type: "threadUnarchive",
          threadId,
        }).catch((error) => {
          toast.error(`Failed to restore “${label}”: ${describeError(error)}`);
        });
      },
    },
  });
}
