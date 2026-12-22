import { resampleTo16k } from "./wav";

export function pcm16FromFloat(input: Float32Array, sourceRate: number): Int16Array {
  return resampleTo16k(input, sourceRate);
}

export function base64ToBytes(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
