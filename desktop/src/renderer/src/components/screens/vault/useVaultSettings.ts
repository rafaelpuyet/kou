import { useEffect, useState } from "react";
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
import { validDomain, validExpiry } from "./helpers";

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
  const [changeOpen, setChangeOpen] = useState(false);
  const [currentPin, setCurrentPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [newPinConfirm, setNewPinConfirm] = useState("");

  const [autoOpen, setAutoOpen] = useState<string | null>(null);
  const [credMode, setCredMode] = useState<"login" | "card" | null>(null);
  const [title, setTitle] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [number, setNumber] = useState("");
  const [expiry, setExpiry] = useState("");
  const [cvv, setCvv] = useState("");
  const [domain, setDomain] = useState("");

  useEffect(() => {
    let cancelled = false;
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
        if (next.unlocked) {
          const list = await api.vaultCredentials();
          if (!cancelled) setCredentials(list);
        }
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
      if (err.code === "wrong_pin") {
        setError(t("vault.wrongPin"));
        return;
      }
      setError(err.message || fallback);
      return;
    }
    setError(fallback);
  }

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
    setBusy("create");
    setError(null);
    try {
      const api = await apiFor(activeId);
      const next = await api.createVaultPin(pin);
      setStatus(next);
      setPin("");
      setPinConfirm("");
      toast(t("settings.vaultPinCreated"), "success");
      if (next.unlocked) await refreshCredentials(api);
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
    setBusy("unlock");
    setError(null);
    try {
      const api = await apiFor(activeId);
      const next = await api.unlockVault(unlockPin);
      setStatus(next);
      setUnlockPin("");
      await refreshCredentials(api);
    } catch (err) {
      applyError(err, t("vault.wrongPin"));
    } finally {
      setBusy(null);
    }
  }

  async function lock() {
    if (!activeId || busy !== null) return;
    setBusy("lock");
    setError(null);
    try {
      const api = await apiFor(activeId);
      const next = await api.lockVault();
      setStatus(next);
      setCredentials([]);
      setChangeOpen(false);
      setCredMode(null);
    } catch (err) {
      applyError(err, t("vault.failed"));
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

  function buildCredential(): { input: VaultCredentialInput } | { error: string } {
    const trimmedTitle = title.trim();
    const trimmedDomain = domain.trim();
    if (credMode === "login") {
      if (!trimmedTitle || !identifier.trim() || !password || !trimmedDomain) {
        return { error: t("vault.required") };
      }
      if (!validDomain(trimmedDomain)) return { error: t("vault.domainInvalid") };
      return {
        input: {
          type: "login",
          title: trimmedTitle,
          identifier: identifier.trim(),
          password,
          domain: trimmedDomain,
        },
      };
    }
    if (!trimmedTitle || !number.trim() || !expiry.trim() || !cvv.trim()) {
      return { error: t("vault.required") };
    }
    if (!/^\d[\d\s-]{7,}$/.test(number.trim())) return { error: t("vault.cardNumberInvalid") };
    if (!validExpiry(expiry)) return { error: t("vault.expiryInvalid") };
    if (!/^\d{3,4}$/.test(cvv.trim())) return { error: t("vault.cvvInvalid") };
    return {
      input: {
        type: "card",
        title: trimmedTitle,
        number: number.trim(),
        expiry: expiry.trim(),
        cvv: cvv.trim(),
      },
    };
  }

  function clearCredentialFields() {
    setTitle("");
    setIdentifier("");
    setPassword("");
    setNumber("");
    setExpiry("");
    setCvv("");
    setDomain("");
  }

  async function addCredential() {
    if (!activeId || busy !== null || credMode === null) return;
    const result = buildCredential();
    if ("error" in result) {
      setError(result.error);
      return;
    }
    setBusy("save");
    setError(null);
    try {
      const api = await apiFor(activeId);
      await api.addVaultCredential(result.input);
      await refreshCredentials(api);
      clearCredentialFields();
      setCredMode(null);
      toast(t("settings.vaultCredentialAdded"), "success");
    } catch (err) {
      applyError(err, t("settings.vaultSaveFailed"));
    } finally {
      setBusy(null);
    }
  }

  async function saveAuto(id: string, auto: VaultAutoRule | null, pin?: string): Promise<boolean> {
    if (!activeId || busy !== null) return false;
    setBusy(`auto:${id}`);
    setError(null);
    try {
      const api = await apiFor(activeId);
      await api.setVaultAuto(id, auto, pin);
      await refreshCredentials(api);
      setAutoOpen(null);
      toast(t("settings.vaultCredentialAdded"), "success");
      return true;
    } catch (err) {
      applyError(err, t("settings.vaultSaveFailed"));
      return false;
    } finally {
      setBusy(null);
    }
  }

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
    autoOpen,
    busy,
    changeOpen,
    changePin,
    createPin,
    credMode,
    credentials,
    currentPin,
    cvv,
    domain,
    error,
    expiry,
    identifier,
    loadFailed,
    lock,
    lockedOut,
    lockoutEnd,
    newPin,
    newPinConfirm,
    now,
    number,
    password,
    pin,
    pinConfirm,
    removeCredential,
    saveAuto,
    setAutoOpen,
    setChangeOpen,
    setCredMode,
    setCurrentPin,
    setCvv,
    setDomain,
    setError,
    setExpiry,
    setIdentifier,
    setNewPin,
    setNewPinConfirm,
    setNumber,
    setPassword,
    setPin,
    setPinConfirm,
    setReloadKey,
    setTitle,
    setUnlockPin,
    status,
    t,
    title,
    unavailable,
    unlock,
    unlockPin,
  };
}
