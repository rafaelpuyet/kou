import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../../../api/client";
import type {
  VaultAutoRule,
  VaultCredentialInput,
  VaultCredentialSummary,
  VaultStatus,
} from "../../../api/models";
import { useI18n } from "../../../i18n";
import { apiFor } from "../../../session/manager";
import { useAppStore } from "../../../store/app";
import { useNow } from "../useNow";

async function lockAgain(instanceId: string) {
  await (await apiFor(instanceId)).lockVault().catch(() => undefined);
}

export function useVaultSettings() {
  const { t } = useI18n();
  const activeId = useAppStore((state) => state.activeId);
  const toast = useAppStore((state) => state.toast);
  const now = useNow(1000);

  const [status, setStatus] = useState<VaultStatus | null | undefined>(undefined);
  const [unavailable, setUnavailable] = useState(false);
  const [loadFailed, setLoadFailed] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [credentials, setCredentials] = useState<VaultCredentialSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [pin, setPin] = useState("");
  const [pinConfirm, setPinConfirm] = useState("");
  const [unlockPin, setUnlockPin] = useState("");
  /** The PIN entered in this visit, for what needs it. Leaving forgets it and locks the vault. */
  const [entered, setEntered] = useState<string | null>(null);
  const visit = useRef(0);
  const [changeOpen, setChangeOpen] = useState(false);
  const [currentPin, setCurrentPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [newPinConfirm, setNewPinConfirm] = useState("");

  const [panel, setPanel] = useState<{ id: string; open: "auto" | "edit" } | null>(null);
  const [credMode, setCredMode] = useState<"login" | "card" | null>(null);

  const open = entered !== null;
  useEffect(() => {
    if (!activeId || !open) return;
    return () => {
      void lockAgain(activeId);
    };
  }, [activeId, open]);

  useEffect(() => {
    let cancelled = false;
    setEntered(null);
    setStatus(undefined);
    setCredentials([]);
    setError(null);
    setUnavailable(false);
    setLoadFailed(null);
    if (!activeId) {
      setStatus(null);
      setUnavailable(true);
      return;
    }
    void (async () => {
      try {
        const api = await apiFor(activeId);
        const next = await api.vaultStatus();
        if (cancelled) return;
        setStatus(next);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) {
          setStatus(null);
          setUnavailable(true);
        } else {
          setStatus(null);
          setLoadFailed(err);
        }
      }
    })();
    return () => {
      cancelled = true;
      visit.current += 1;
    };
  }, [activeId, reloadKey]);

  const lockoutEnd =
    status && status.lockoutUntil !== null && status.lockoutUntil > now ? status.lockoutUntil : null;
  const lockedOut = lockoutEnd !== null;

  function applyError(err: unknown, fallback: string) {
    if (err instanceof ApiError) {
      if (err.code === "locked_out" || err.status === 429) {
        const until =
          err.lockoutUntil ??
          (err.retryAfterSeconds ? Date.now() + err.retryAfterSeconds * 1000 : Date.now() + 1000);
        setStatus((previous) => (previous ? { ...previous, lockoutUntil: until } : previous));
        setError(null);
        return;
      }
      // Locked or changed from another device, or the server started again.
      if (err.code === "vault_locked" || (err.code === "wrong_pin" && entered !== null && !changeOpen)) {
        setEntered(null);
        setError(null);
        return;
      }
      if (err.code === "wrong_pin") {
        setError(t("vault.wrongPin"));
        return;
      }
      setError(err.message || fallback);
      return;
    }
    setError(fallback);
  }

  /** Shows what is saved, unless the person left while the PIN was being checked. */
  async function enter(api: Awaited<ReturnType<typeof apiFor>>, pin: string, from: number) {
    if (visit.current !== from) return void (await api.lockVault());
    setEntered(pin);
    await refreshCredentials(api);
  }

  const loadIcon = useCallback(async (id: string) => (activeId ? (await apiFor(activeId)).vaultIcon(id) : ""), [activeId]);

  async function refreshCredentials(api: Awaited<ReturnType<typeof apiFor>>) {
    const list = await api.vaultCredentials();
    setCredentials(list);
  }

  async function createPin() {
    if (!activeId || busy !== null) return;
    if (!/^\d{6}$/.test(pin)) {
      setError(t("vault.pinFormat"));
      return;
    }
    if (pin !== pinConfirm) {
      setError(t("vault.pinMismatch"));
      return;
    }
    const from = visit.current;
    setBusy("create");
    setError(null);
    try {
      const api = await apiFor(activeId);
      const next = await api.createVaultPin(pin);
      setStatus(next);
      setPin("");
      setPinConfirm("");
      toast(t("settings.vaultPinCreated"), "success");
      await enter(api, pin, from);
    } catch (err) {
      applyError(err, t("settings.vaultPinFailed"));
    } finally {
      setBusy(null);
    }
  }

  async function unlock() {
    if (!activeId || busy !== null) return;
    if (!/^\d{6}$/.test(unlockPin)) {
      setError(t("vault.pinFormat"));
      return;
    }
    const from = visit.current;
    setBusy("unlock");
    setError(null);
    try {
      const api = await apiFor(activeId);
      const next = await api.unlockVault(unlockPin);
      setStatus(next);
      setUnlockPin("");
      await enter(api, unlockPin, from);
    } catch (err) {
      applyError(err, t("vault.wrongPin"));
    } finally {
      setBusy(null);
    }
  }

  async function changePin() {
    if (!activeId || busy !== null) return;
    if (!/^\d{6}$/.test(currentPin) || !/^\d{6}$/.test(newPin)) {
      setError(t("vault.pinFormat"));
      return;
    }
    if (newPin !== newPinConfirm) {
      setError(t("vault.pinMismatch"));
      return;
    }
    setBusy("change");
    setError(null);
    try {
      const api = await apiFor(activeId);
      const next = await api.changeVaultPin(currentPin, newPin);
      setStatus(next);
      setEntered(newPin);
      setCurrentPin("");
      setNewPin("");
      setNewPinConfirm("");
      setChangeOpen(false);
      toast(t("settings.vaultPinChanged"), "success");
    } catch (err) {
      applyError(err, t("settings.vaultPinFailed"));
    } finally {
      setBusy(null);
    }
  }

  /** Runs one change with the PIN already entered and shows the list again. */
  async function save(change: (api: Awaited<ReturnType<typeof apiFor>>, pin: string) => Promise<unknown>) {
    if (!activeId || busy !== null || entered === null) return;
    setBusy("save");
    setError(null);
    try {
      const api = await apiFor(activeId);
      await change(api, entered);
      await refreshCredentials(api);
      setPanel(null);
      setCredMode(null);
      toast(t("settings.vaultCredentialAdded"), "success");
    } catch (err) {
      applyError(err, t("settings.vaultSaveFailed"));
    } finally {
      setBusy(null);
    }
  }

  const addCredential = (input: VaultCredentialInput) => save((api) => api.addVaultCredential(input));
  const editCredential = (id: string, input: VaultCredentialInput) => save((api, pin) => api.updateVaultCredential(id, input, pin));
  const saveAuto = (id: string, auto: VaultAutoRule | null) => save((api, pin) => api.setVaultAuto(id, auto, pin));

  async function removeCredential(id: string) {
    if (!activeId || busy !== null) return;
    setBusy(`remove:${id}`);
    setError(null);
    try {
      const api = await apiFor(activeId);
      await api.removeVaultCredential(id);
      setCredentials((items) => items.filter((item) => item.id !== id));
      toast(t("settings.vaultCredentialRemoved"), "success");
    } catch (err) {
      applyError(err, t("settings.vaultRemoveFailed"));
    } finally {
      setBusy(null);
    }
  }

  return {
    addCredential,
    busy,
    changeOpen,
    changePin,
    createPin,
    credMode,
    credentials,
    currentPin,
    editCredential,
    error,
    loadFailed,
    loadIcon,
    lockedOut,
    lockoutEnd,
    newPin,
    newPinConfirm,
    now,
    open,
    panel,
    pin,
    pinConfirm,
    removeCredential,
    saveAuto,
    setChangeOpen,
    setCredMode,
    setCurrentPin,
    setError,
    setNewPin,
    setNewPinConfirm,
    setPanel,
    setPin,
    setPinConfirm,
    setReloadKey,
    setUnlockPin,
    status,
    t,
    unavailable,
    unlock,
    unlockPin,
  };
}
