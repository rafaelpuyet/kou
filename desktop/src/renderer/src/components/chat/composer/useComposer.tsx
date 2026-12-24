import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { TodoSummary } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { sendMessage, setDraftText } from "../../../session/manager";
import { useAppStore } from "../../../store/app";
import type { OutboxUpload } from "../../../store/chat";
import { chatVoiceDraft } from "../../../session/voice-drafts";
import { newUploadId, type ReplyTarget } from "../helpers";
import { useVoiceRecording } from "../useVoiceRecording";

export interface ComposerProps {
  activeId: string;
  sessionId: string;
  draftText: string;
  pendingUpload: OutboxUpload | null;
  pendingTask: TodoSummary | null;
  replyTo: ReplyTarget | null;
  /** What is sent now waits for the call to end. */
  inCall: boolean;
  onAttachFile: (file: File) => void;
  onOpenTaskPicker: () => void;
  onClearUpload: () => void;
  onClearTask: () => void;
  onCancelReply: () => void;
  onSent: () => void;
}

const MAX_TEXTAREA_HEIGHT = 124;

export function useComposer(props: ComposerProps) {
  const {
    activeId,
    sessionId,
    draftText,
    pendingUpload,
    pendingTask,
    replyTo,
    onAttachFile,
    onClearUpload,
    onClearTask,
    onSent,
  } = props;
  const { t } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const [text, setTextState] = useState(draftText);
  const [menuOpen, setMenuOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const attachRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const activeKey = `${activeId}:${sessionId}`;
  const voice = useVoiceRecording({ draftKey: chatVoiceDraft(activeKey) });
  const lastActiveRef = useRef(activeKey);

  useEffect(() => {
    setTextState(draftText);
  }, [activeKey, draftText]);

  useEffect(() => {
    if (lastActiveRef.current === activeKey) return;
    lastActiveRef.current = activeKey;
    setMenuOpen(false);
  }, [activeKey]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (attachRef.current && !attachRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuOpen(false);
        attachRef.current?.querySelector("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (replyTo || pendingTask || pendingUpload) textareaRef.current?.focus();
  }, [replyTo, pendingTask, pendingUpload]);

  useLayoutEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = "0px";
    const next = Math.min(Math.max(element.scrollHeight, 44), MAX_TEXTAREA_HEIGHT);
    element.style.height = `${next}px`;
  }, [text]);

  const updateText = (value: string) => {
    setTextState(value);
    setDraftText(activeId, sessionId, value);
  };

  const hasContent = Boolean(text.trim() || pendingUpload || pendingTask);

  const send = () => {
    if (!hasContent || voice.recording) return;
    const out = text.trim();
    const reply = replyTo?.id ?? null;
    const todo = pendingTask;
    if (pendingUpload) sendMessage(activeId, sessionId, out, pendingUpload, { replyTo: reply, todo });
    else sendMessage(activeId, sessionId, out, undefined, { replyTo: reply, todo });
    setTextState("");
    setDraftText(activeId, sessionId, "");
    onClearUpload();
    onClearTask();
    onSent();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = event.clipboardData?.files;
    if (!files || files.length === 0) return;
    const file = files[0];
    if (!file) return;
    if (!file.type.startsWith("image/")) return;
    event.preventDefault();
    onAttachFile(file);
  };

  const onFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) onAttachFile(file);
  };

  const startVoice = async () => {
    const started = await voice.start();
    if (!started) toast(t("call.micDenied"), "error");
  };

  const resumeVoice = async () => {
    if (!(await voice.resume())) toast(t("call.micDenied"), "error");
  };

  const stopAndSendVoice = async () => {
    const result = await voice.stop();
    if (!result) return;
    const previewUrl =
      typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(
            new Blob([result.bytes as unknown as BlobPart], { type: result.mime || "audio/wav" }),
          )
        : undefined;
    sendMessage(
      activeId,
      sessionId,
      "",
      {
        name: "voice.wav",
        mime: "audio/wav",
        bytes: result.bytes,
        previewUrl,
        isAudio: true,
        voiceDuration: result.seconds,
        peaks: result.peaks,
      },
      { voiceUploadId: newUploadId(), replyTo: replyTo?.id ?? null, todo: pendingTask },
    );
    voice.clearDraft();
    onClearTask();
    onSent();
  };

  return {
    t,
    voice,
    text,
    menuOpen,
    setMenuOpen,
    textareaRef,
    attachRef,
    fileInputRef,
    imageInputRef,
    hasContent,
    updateText,
    send,
    onKeyDown,
    onPaste,
    onFileInput,
    startVoice,
    resumeVoice,
    stopAndSendVoice,
  };
}
