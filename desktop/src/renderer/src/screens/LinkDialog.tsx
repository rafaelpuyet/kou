import { useEffect, useRef } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../store/app";
import { OnboardingScreen } from "./onboarding/OnboardingScreen";

/** Links another Kou without leaving the app that is already set up. */
export function LinkDialog() {
  const { t } = useI18n();
  const finish = useAppStore((state) => state.finishOnboarding);
  const linkAddress = useAppStore((state) => state.linkAddress);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  return (
    <dialog
      className="provider-dialog link-dialog"
      ref={dialog}
      aria-label={t(linkAddress ? "sidebar.contextReconnect" : "onboarding.remoteTitlePage")}
      onCancel={(event) => {
        if (dialog.current?.querySelector(".provider-close:disabled")) event.preventDefault();
      }}
      onClose={finish}
    >
      <OnboardingScreen onClose={() => dialog.current?.close()} />
    </dialog>
  );
}
