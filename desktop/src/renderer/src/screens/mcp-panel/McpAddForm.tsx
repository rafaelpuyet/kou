import { AccessOptions } from "./helpers";
import type { useMcpPanel } from "./useMcpPanel";

export function McpAddForm(props: ReturnType<typeof useMcpPanel>) {
  const { addAsk, addReadOnly, blocked, busy, closeForm, formError, formOpen, local, mode, setAddAsk, setAddReadOnly, setFormError, setMode, submit, t } = props;

  if (!local || !formOpen) return null;

  return (
      <form
        className="mcp-form"
        noValidate
        onSubmit={(event) => void submit(event)}
        onChange={() => {
          if (formError) setFormError(null);
        }}
      >
        <p className="mcp-warning">{t("mcp.trust")}</p>
        <div className="mcp-form-grid">
          <div className="field mcp-field">
            <label className="field-label" htmlFor="mcp-name">
              {t("mcp.name")}
            </label>
            <input
              id="mcp-name"
              name="name"
              className="input"
              placeholder={t("mcp.namePlaceholder")}
              maxLength={64}
              required
              disabled={busy}
            />
          </div>
          <div className="field mcp-field">
            <span className="field-label">{t("mcp.modeLabel")}</span>
            <fieldset className="mcp-mode" aria-label={t("mcp.modeLabel")}>
              {(["http", "command"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  className={`mcp-mode-btn${mode === value ? " is-active" : ""}`}
                  aria-pressed={mode === value}
                  disabled={busy}
                  onClick={() => {
                    setMode(value);
                    setFormError(null);
                  }}
                >
                  {t(value === "http" ? "mcp.modeHttp" : "mcp.modeCommand")}
                </button>
              ))}
            </fieldset>
          </div>
          {mode === "http" ? (
            <div className="field mcp-field mcp-field-wide">
              <label className="field-label" htmlFor="mcp-url">
                {t("mcp.url")}
              </label>
              <input
                id="mcp-url"
                name="url"
                className="input"
                type="text"
                inputMode="url"
                placeholder={t("mcp.urlPlaceholder")}
                disabled={busy}
              />
              <span className="mcp-field-hint">{t("mcp.urlHint")}</span>
            </div>
          ) : (
            <>
              <div className="field mcp-field mcp-field-wide">
                <label className="field-label" htmlFor="mcp-command">
                  {t("mcp.command")}
                </label>
                <input
                  id="mcp-command"
                  name="command"
                  className="input"
                  placeholder={t("mcp.commandPlaceholder")}
                  disabled={busy}
                />
              </div>
              <div className="field mcp-field mcp-field-wide">
                <label className="field-label" htmlFor="mcp-args">
                  {t("mcp.args")}
                </label>
                <textarea
                  id="mcp-args"
                  name="args"
                  className="input mcp-args"
                  rows={3}
                  placeholder={t("mcp.argsPlaceholder")}
                  disabled={busy}
                />
              </div>
              <p className="mcp-field-hint mcp-field-wide">{t("mcp.commandHint")}</p>
            </>
          )}
        </div>
        <AccessOptions
          readOnly={addReadOnly}
          ask={addAsk}
          disabled={busy}
          onReadOnly={(value) => setAddReadOnly(value)}
          onAsk={(value) => setAddAsk(value)}
        />
        <div className="mcp-form-actions">
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy || blocked}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null}
            {busy ? t("mcp.adding") : t("mcp.save")}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={closeForm}>
            {t("mcp.cancel")}
          </button>
        </div>
        {formError ? (
          <p className="error-text" role="alert">
            {t(formError)}
          </p>
        ) : null}
      </form>
  );
}
