import { create } from "zustand";
import type { SessionDialog } from "./helpers";

/** The session dialog lives in the sidebar and opens from any screen. */
export const useSessionDialog = create<{ dialog: SessionDialog | null }>(() => ({ dialog: null }));

export function openSessionDialog(dialog: SessionDialog | null): void {
  useSessionDialog.setState({ dialog });
}
