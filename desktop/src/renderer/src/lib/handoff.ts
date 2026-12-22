import type { HandoffInfo, HandoffStatus } from "../api/models";

export interface HandoffRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface HandoffSize {
  width: number;
  height: number;
}

export function handoffState(handoff: HandoffInfo): HandoffStatus {
  if (handoff.closed) return handoff.status ?? "expired";
  return "pending";
}

/** Maps a pointer position inside the stage to the remote page viewport, honoring letterboxing. */
export function mapHandoffPoint(
  stage: HandoffRect,
  remote: HandoffSize,
  clientX: number,
  clientY: number,
): { x: number; y: number } {
  if (stage.width <= 0 || stage.height <= 0 || remote.width <= 0 || remote.height <= 0) {
    return { x: 0, y: 0 };
  }
  const scale = Math.min(stage.width / remote.width, stage.height / remote.height);
  const contentWidth = remote.width * scale;
  const contentHeight = remote.height * scale;
  const offsetX = (stage.width - contentWidth) / 2;
  const offsetY = (stage.height - contentHeight) / 2;
  const x = ((clientX - stage.left - offsetX) / contentWidth) * remote.width;
  const y = ((clientY - stage.top - offsetY) / contentHeight) * remote.height;
  return {
    x: Math.min(Math.max(x, 0), Math.max(0, remote.width - 1)),
    y: Math.min(Math.max(y, 0), Math.max(0, remote.height - 1)),
  };
}

export function handoffMouseButton(button: number): "left" | "middle" | "right" {
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return "left";
}

export interface HandoffKeyInput {
  key: string;
  code: string;
  keyCode: number;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

export interface HandoffKeyMessage {
  type: "key";
  action: "down" | "up";
  key: string;
  code: string;
  vk: number;
  modifiers: number;
  text: string;
}

export function cdpModifiers(
  input: Pick<HandoffKeyInput, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">,
): number {
  return (
    (input.altKey ? 1 : 0) |
    (input.ctrlKey ? 2 : 0) |
    (input.metaKey ? 4 : 0) |
    (input.shiftKey ? 8 : 0)
  );
}

export function handoffKeyMessage(input: HandoffKeyInput, action: "down" | "up"): HandoffKeyMessage {
  const altGraph = input.ctrlKey && input.altKey && !input.metaKey;
  const command = (input.ctrlKey || input.metaKey || input.altKey) && !altGraph;
  const printable = [...input.key].length === 1;
  const text = action === "down" && printable && !command ? input.key : "";
  return {
    type: "key",
    action,
    key: input.key,
    code: input.code,
    vk: input.keyCode,
    modifiers: cdpModifiers(input),
    text,
  };
}

export function wheelDelta(delta: number, deltaMode: number): number {
  if (deltaMode === 1) return delta * 16;
  if (deltaMode === 2) return delta * 400;
  return delta;
}
