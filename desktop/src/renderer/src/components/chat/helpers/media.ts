export type MediaKind = "image" | "audio" | "video" | "pdf" | "file";

export const AUDIO_MARKER = /^\[audio (.+?) (?:\(transcribed\)\]:([\s\S]*)|\(untranscribed\)\](?: ([\s\S]*))?)$/;

export const FILE_MARKER = /^\[file (.+?) \(([^)\r\n]+)\)\](?: ([\s\S]*))?$/;

export function messageDisplayText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const audio = AUDIO_MARKER.exec(trimmed);
  if (audio) return (audio[2] ?? audio[3] ?? "").trim();
  const file = FILE_MARKER.exec(trimmed);
  if (file) return (file[3] ?? "").trim();
  return text;
}

export function mimeForName(name: string): string {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "svg":
      return "image/svg+xml";
    case "mp3":
      return "audio/mpeg";
    case "wav":
      return "audio/wav";
    case "ogg":
      return "audio/ogg";
    case "m4a":
      return "audio/mp4";
    case "mp4":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "mov":
      return "video/quicktime";
    case "pdf":
      return "application/pdf";
    default:
      return "";
  }
}

export function mediaKind(mime: string, name = ""): MediaKind {
  const value = mime.toLowerCase();
  if (value.startsWith("image/")) return "image";
  if (value.startsWith("video/")) return "video";
  if (value.startsWith("audio/") || value.startsWith("application/ogg")) return "audio";
  if (value === "application/pdf") return "pdf";
  if (
    value === "" ||
    value.startsWith("application/octet-stream") ||
    value.startsWith("binary/octet-stream")
  ) {
    const guess = mimeForName(name);
    if (guess.startsWith("image/")) return "image";
    if (guess.startsWith("audio/")) return "audio";
    if (guess.startsWith("video/")) return "video";
    if (guess === "application/pdf") return "pdf";
  }
  return "file";
}
