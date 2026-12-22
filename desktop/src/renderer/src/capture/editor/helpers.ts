import { useEffect, useState } from "react";
import { KouApi } from "../../api/client";
import { translateNow } from "../../i18n";
import { getBridge } from "../../lib/bridge";

export async function apiForTarget(instanceId: string): Promise<KouApi | null> {
  const kou = getBridge();
  if (!kou) return null;
  const state = await kou.instances.list();
  const record = state.instances.find((item) => item.id === instanceId);
  if (!record) return null;
  const token = (await kou.instances.token(instanceId)) ?? "";
  return new KouApi({ baseUrl: record.baseUrl, token, scope: instanceId });
}

export function loadImage(bytes: Uint8Array, mime: string): Promise<{ image: HTMLImageElement; url: string }> {
  const blob = new Blob([bytes as unknown as BlobPart], { type: mime || "image/png" });
  const url = URL.createObjectURL(blob);
  const image = new Image();
  image.src = url;
  const ready =
    typeof image.decode === "function"
      ? image.decode()
      : new Promise<void>((resolve, reject) => {
          image.onload = () => resolve();
          image.onerror = () => reject(new Error(translateNow("error.imageDecode")));
        });
  return ready.then(
    () => ({ image, url }),
    (error: unknown) => {
      URL.revokeObjectURL(url);
      throw error;
    },
  );
}

export function useViewportSize(): { width: number; height: number } {
  const [size, setSize] = useState(() => ({
    width: Math.max(1, window.innerWidth),
    height: Math.max(1, window.innerHeight),
  }));
  useEffect(() => {
    const update = () =>
      setSize({
        width: Math.max(1, window.innerWidth),
        height: Math.max(1, window.innerHeight),
      });
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return size;
}
