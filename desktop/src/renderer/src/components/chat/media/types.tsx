export interface Photo {
  url: string;
  name: string;
}

export interface OpenImage extends Photo {
  gallery?: Photo[];
  index?: number;
}

export function photoFromThread(button: HTMLButtonElement, photo: Photo): OpenImage {
  const thread = button.closest(".chat-timeline, .session-media");
  if (!thread) return photo;
  const images = Array.from(thread.querySelectorAll<HTMLImageElement>(".attachment-image-btn img"));
  const index = images.findIndex((image) => button.contains(image));
  if (index < 0 || images.length < 2) return photo;
  return { ...photo, index, gallery: images.map(({ src, alt }) => ({ url: src, name: alt })) };
}

export type OpenImageHandler = (image: OpenImage) => void;
