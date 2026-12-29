import { useEffect, useRef, useState } from "react";
import type { CaptureTarget } from "../../../shared/types";
import { KouAvatar } from "../components/KouAvatar";
import { KouApi } from "../api/client";
import type { Session } from "../api/models";
import { useI18n } from "../i18n";
import { getBridge } from "../lib/bridge";

interface TargetGroup {
  instanceId: string;
  instanceName: string;
  sessions: Session[];
}

type TargetStatus = "loading" | "ready" | "empty" | "error";

interface TargetSelectorProps {
  value: CaptureTarget | null;
  disabled?: boolean;
  onChange: (target: CaptureTarget | null) => void;
}

export function encodeTarget(target: CaptureTarget): string {
  return JSON.stringify([target.instanceId, target.sessionId]);
}

export function decodeTarget(raw: string): CaptureTarget | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [instanceId, sessionId] = parsed;
    if (typeof instanceId !== "string" || typeof sessionId !== "string") return null;
    if (instanceId === "" || sessionId === "") return null;
    return { instanceId, sessionId };
  } catch {
    return null;
  }
}

function isValidTarget(groups: TargetGroup[], candidate: CaptureTarget | null): candidate is CaptureTarget {
  if (!candidate) return false;
  return groups.some(
    (group) =>
      group.instanceId === candidate.instanceId &&
      group.sessions.some((session) => session.id === candidate.sessionId),
  );
}

export function TargetSelector({ value, disabled = false, onChange }: TargetSelectorProps) {
  const { t } = useI18n();
  const [groups, setGroups] = useState<TargetGroup[]>([]);
  const [status, setStatus] = useState<TargetStatus>("loading");
  const [reloadToken, setReloadToken] = useState(0);
  const onChangeRef = useRef(onChange);
  const valueRef = useRef(value);
  const touchedRef = useRef(false);
  onChangeRef.current = onChange;
  valueRef.current = value;

  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    void (async () => {
      const kou = getBridge();
      if (!kou) {
        if (!cancelled) {
          setStatus("error");
          onChangeRef.current(null);
        }
        return;
      }
      try {
        const [state, stored] = await Promise.all([
          kou.instances.list(),
          kou.capture.defaultTarget(),
        ]);
        const results = await Promise.all(
          state.instances.map(async (instance) => {
            try {
              const token = (await kou.instances.token(instance.id)) ?? "";
              const api = new KouApi({ baseUrl: instance.baseUrl, token, scope: instance.id });
              const sessions = await api.listSessions();
              return {
                instanceId: instance.id,
                instanceName: instance.name,
                sessions,
                failed: false,
              };
            } catch {
              return {
                instanceId: instance.id,
                instanceName: instance.name,
                sessions: [] as Session[],
                failed: true,
              };
            }
          }),
        );
        if (cancelled) return;
        const next = results.filter((group) => group.sessions.length > 0);
        setGroups(next);
        if (next.length === 0) {
          setStatus(results.some((group) => group.failed) ? "error" : "empty");
          onChangeRef.current(null);
          return;
        }
        setStatus("ready");
        const pickFirst = (): CaptureTarget | null => {
          const active = next.find((group) => group.instanceId === state.activeId) ?? next[0];
          if (!active) return null;
          const session = active.sessions.find((item) => item.default) ?? active.sessions[0];
          return session ? { instanceId: active.instanceId, sessionId: session.id } : null;
        };
        const current = valueRef.current;
        if (!touchedRef.current) {
          const chosen = isValidTarget(next, current)
            ? current
            : isValidTarget(next, stored)
              ? stored
              : pickFirst();
          onChangeRef.current(chosen);
        } else if (!isValidTarget(next, current)) {
          onChangeRef.current(pickFirst());
        }
      } catch {
        if (!cancelled) setStatus("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  const selectedValue = isValidTarget(groups, value) ? encodeTarget(value) : "";

  const selected = groups.find((group) => group.instanceId === value?.instanceId);
  const session = selected?.sessions.find((item) => item.id === value?.sessionId);
  return (
    <div className="field capture-field">
      {selected && (
        <span className="capture-instance" title={selected.instanceName}>
          <KouAvatar identity={selected.instanceName} size={26} />
          {groups.length > 1 && <span>{selected.instanceName}</span>}
        </span>
      )}
      <label className="field-label" htmlFor="capture-target">
        {t("capture.target")}
      </label>
      {status === "loading" ? (
        <div className="settings-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <span>{t("capture.targetLoading")}</span>
        </div>
      ) : status === "error" ? (
        <div className="error-text" role="alert">
          <span>{t("capture.targetError")}</span>
          <button
            type="button"
            className="link-btn"
            onClick={() => setReloadToken((token) => token + 1)}
          >
            {t("capture.targetRetry")}
          </button>
        </div>
      ) : status === "empty" ? (
        <p className="section-hint">{t("capture.targetEmpty")}</p>
      ) : (
        <select
          id="capture-target"
          title={session?.name}
          className="select"
          disabled={disabled}
          value={selectedValue}
          onChange={(event) => {
            const next = decodeTarget(event.target.value);
            if (!next) return;
            touchedRef.current = true;
            onChange(next);
          }}
        >
          {groups.map((group) => (
            <optgroup key={group.instanceId} label={group.instanceName}>
              {group.sessions.map((session) => (
                <option
                  key={session.id}
                  value={encodeTarget({ instanceId: group.instanceId, sessionId: session.id })}
                >
                  {session.name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      )}
    </div>
  );
}
