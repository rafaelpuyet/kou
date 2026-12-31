import { Icon } from "../components/Icon";
import { KouAvatar } from "../components/KouAvatar";
import { getBridge } from "../lib/bridge";
import { AnnotationCanvas } from "./AnnotationCanvas";
import { EditorToolbar } from "./EditorToolbar";
import { redoHistory, undoHistory } from "./shapes";
import { TargetSelector } from "./TargetSelector";
import { useCaptureEditor } from "./editor/useCaptureEditor";
import { VoiceNoteRecorder } from "./VoiceNoteRecorder";

export function CaptureEditor() {
  const {
    t,
    audio,
    busy,
    canRedo,
    canUndo,
    clearShapes,
    color,
    commitShape,
    delivered,
    dockStyle,
    dragCss,
    dragRegion,
    drawing,
    editing,
    finishSelectDrag,
    handleSelectPointerDown,
    handleSelectPointerMove,
    hidden,
    image,
    loadError,
    message,
    opacity,
    region,
    regionCss,
    reselect,
    reselecting,
    retake,
    retaking,
    selectFullScreen,
    send,
    sendError,
    sending,
    setAudio,
    setColor,
    setDrawing,
    setHidden,
    setHistory,
    setMessage,
    setOpacity,
    setSendError,
    setTarget,
    setThickness,
    setTool,
    setVoiceRecording,
    shapes,
    target,
    thickness,
    tool,
    toolbarStyle,
    viewport,
    voiceRecording,
  } = useCaptureEditor();

  return (
    <div className={`capture-app${editing ? " is-editing" : " is-selecting"}`}>
      {delivered ? (
        <div className="capture-empty" role="status">
          <KouAvatar identity="kou" size={56} />
          <span>{t("capture.delivered")}</span>
          <button type="button" className="btn btn-soft" onClick={() => void getBridge()?.capture.close()}>
            {t("capture.close")}
          </button>
        </div>
      ) : loadError || !image ? (
        <div className="capture-empty">
          {loadError ? (
            <>
              <KouAvatar identity="kou" size={56} />
              <p className="empty-note" role="alert">{t("capture.loadFailed")}</p>
              <button type="button" className="btn btn-primary" disabled={retaking} onClick={() => void retake()}>
                {t("capture.retake")}
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => void getBridge()?.capture.close()}>
                {t("capture.close")}
              </button>
            </>
          ) : (
            <span className="spinner" aria-hidden="true" />
          )}
        </div>
      ) : (
        <div className={`capture-overlay${hidden ? " is-clean" : ""}`}>
          <img className="capture-backdrop" src={image.src} alt="" draggable={false} />
          {!editing || regionCss === null || region === null ? (
            <>
              {dragCss ? (
                <div
                  className="capture-selection"
                  style={{
                    left: dragCss.left,
                    top: dragCss.top,
                    width: dragCss.width,
                    height: dragCss.height,
                  }}
                  aria-hidden="true"
                />
              ) : (
                <div className="capture-veil" aria-hidden="true" />
              )}
              <div
                className="capture-select-surface"
                onPointerDown={handleSelectPointerDown}
                onPointerMove={handleSelectPointerMove}
                onPointerUp={(event) => finishSelectDrag(event, false)}
                onPointerCancel={(event) => finishSelectDrag(event, true)}
              />
              {dragRegion && dragCss ? (
                <div
                  className="capture-selection-size"
                  style={{
                    left: Math.max(8, Math.min(viewport.width - 110, dragCss.left)),
                    top: dragCss.top >= 34 ? dragCss.top - 28 : dragCss.top + 8,
                  }}
                >
                  {`${Math.round(dragRegion.width)} × ${Math.round(dragRegion.height)}`}
                </div>
              ) : (
                <div className="capture-select-hint" role="status">
                  <KouAvatar identity="kou" size={28} />
                  <span>{t("capture.selectArea")}</span>
                  <button className="btn btn-soft btn-sm" type="button" onClick={selectFullScreen} aria-label={t("capture.fullScreen")} aria-keyshortcuts="Enter">
                    {t("capture.fullScreen")}
                    <kbd>↵</kbd>
                  </button>
                  {reselecting && (
                    <button className="btn btn-ghost btn-sm" type="button" disabled={busy} onClick={() => void retake()}>
                      <Icon name="camera" size={15} />
                      {t(retaking ? "common.loading" : "capture.retake")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    aria-label={t("capture.close")}
                    aria-keyshortcuts="Escape"
                    title={t("capture.close")}
                    onClick={() => void getBridge()?.capture.close()}
                  >
                    <kbd>Esc</kbd>
                  </button>
                </div>
              )}
            </>
          ) : (
            <>
              <div
                className="capture-region-stage"
                style={{
                  left: regionCss.left,
                  top: regionCss.top,
                  width: regionCss.width,
                  height: regionCss.height,
                }}
              >
                <AnnotationCanvas
                  image={image}
                  region={region}
                  shapes={shapes}
                  tool={tool}
                  color={color}
                  thickness={thickness}
                  opacity={opacity}
                  disabled={busy || !drawing}
                  onCommit={commitShape}
                />
              </div>
              <div
                className="capture-region-outline"
                style={{
                  left: regionCss.left,
                  top: regionCss.top,
                  width: regionCss.width,
                  height: regionCss.height,
                }}
                aria-hidden="true"
              />
              {drawing && toolbarStyle ? (
                <div className="capture-toolbar-wrap" style={toolbarStyle}>
                  <EditorToolbar
                    tool={tool}
                    color={color}
                    thickness={thickness}
                    opacity={opacity}
                    canUndo={canUndo}
                    canRedo={canRedo}
                    hasShapes={shapes.length > 0}
                    disabled={busy}
                    onTool={setTool}
                    onColor={setColor}
                    onThickness={setThickness}
                    onOpacity={setOpacity}
                    onUndo={() => setHistory((current) => undoHistory(current))}
                    onRedo={() => setHistory((current) => redoHistory(current))}
                    onClear={clearShapes}
                  />
                </div>
              ) : null}
              {(drawing || hidden) && <button
                type="button"
                className="capture-hide"
                disabled={busy || voiceRecording}
                aria-keyshortcuts="H"
                title={t(hidden ? "capture.show" : "capture.hide")}
                aria-label={t(hidden ? "capture.show" : "capture.hide")}
                onClick={() => setHidden(!hidden)}
              >
                <Icon name="chevronDown" size={16} />
                <kbd>H</kbd>
              </button>}
              <section className="capture-dock" style={dockStyle} aria-label={t("capture.panelTitle")}>
                <div className="capture-dock-compose">
                  <textarea
                    id="capture-message"
                    className="textarea capture-message"
                    rows={1}
                    // biome-ignore lint/a11y/noAutofocus: the capture is framed and writing is the next step
                    autoFocus
                    value={message}
                    placeholder={t("capture.messagePlaceholder")}
                    aria-label={t("capture.message")}
                    disabled={busy}
                    onChange={(event) => setMessage(event.target.value)}
                  />
                  <VoiceNoteRecorder
                    value={audio}
                    disabled={busy}
                    onChange={setAudio}
                    onRecordingChange={setVoiceRecording}
                  />
                  <button
                    type="button"
                    className="btn btn-primary capture-send-btn"
                    aria-keyshortcuts="Enter"
                    disabled={busy || voiceRecording || !target}
                    onClick={() => void send()}
                  >
                    {sending ? <span className="spinner" aria-hidden="true" /> : <Icon name="arrowUp" size={17} />}
                    {sending ? t("capture.sending") : t("capture.send")}
                  </button>
                </div>
                <div className="capture-dock-bar">
                  <TargetSelector value={target} disabled={busy} onChange={(next) => {
                    setTarget(next);
                    setSendError(null);
                  }} />
                  <div className="capture-dock-actions">
                    <button
                      type="button"
                      className={`btn btn-sm ${drawing ? "btn-soft" : "btn-ghost"}`}
                      disabled={busy}
                      aria-pressed={drawing}
                      onClick={() => setDrawing(!drawing)}
                    >
                      <Icon name="pen" size={15} />
                      <span>{t("capture.draw")}</span>
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" disabled={busy || voiceRecording} onClick={reselect}>
                      <Icon name="rect" size={15} />
                      <span>{t("capture.reselect")}</span>
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      aria-label={t("capture.close")}
                      title={t("capture.close")}
                      onClick={() => void getBridge()?.capture.close()}
                    >
                      <Icon name="x" size={17} />
                    </button>
                  </div>
                </div>
                {sendError && <p className="error-text capture-dock-error" role="alert">{sendError}</p>}
              </section>
            </>
          )}
        </div>
      )}
    </div>
  );
}
