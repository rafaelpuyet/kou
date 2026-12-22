import type { PDFDocumentProxy } from "pdfjs-dist";

export interface PdfPreview {
  pages: number;
  thumbnail: string;
}

interface PdfSource {
  doc: Promise<PDFDocumentProxy>;
  pages: Map<number, Promise<string>>;
}

const sources = new Map<string, PdfSource>();
const MAX_CANVAS_EDGE = 4096;
const PAGE_SCALE = 2;
const WHITE = "#ffffff";

let library: Promise<typeof import("pdfjs-dist")> | null = null;

function pdfjs(): Promise<typeof import("pdfjs-dist")> {
  if (!library) {
    library = Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?worker&inline"),
    ]).then(([pdf, worker]) => {
      // The inline worker loads from a blob URL, so it works under the packaged file:// page.
      pdf.GlobalWorkerOptions.workerPort = new worker.default();
      return pdf;
    });
    library.catch(() => {
      library = null;
    });
  }
  return library;
}

async function loadDocument(url: string): Promise<PDFDocumentProxy> {
  const [pdf, bytes] = await Promise.all([
    pdfjs(),
    fetch(url).then((response) => {
      if (!response.ok) throw new Error("Could not read the PDF file.");
      return response.arrayBuffer();
    }),
  ]);
  const task = pdf.getDocument({ data: new Uint8Array(bytes) });
  return task.promise;
}

function source(url: string): PdfSource {
  const cached = sources.get(url);
  if (cached) return cached;
  const entry: PdfSource = { doc: loadDocument(url), pages: new Map() };
  entry.doc.catch(() => {
    if (sources.get(url) === entry) sources.delete(url);
  });
  sources.set(url, entry);
  return entry;
}

function renderPage(entry: PdfSource, pageNumber: number): Promise<string> {
  const cached = entry.pages.get(pageNumber);
  if (cached) return cached;
  const pending = entry.doc.then(async (doc) => {
    const page = await doc.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(PAGE_SCALE, MAX_CANVAS_EDGE / Math.max(base.width, base.height));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport, background: WHITE }).promise;
    page.cleanup();
    return new Promise<string>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(URL.createObjectURL(blob));
        else reject(new Error("Could not encode the PDF page."));
      }, "image/png");
    });
  });
  pending.catch(() => {
    if (entry.pages.get(pageNumber) === pending) entry.pages.delete(pageNumber);
  });
  entry.pages.set(pageNumber, pending);
  return pending;
}

export async function loadPdfPreview(url: string): Promise<PdfPreview> {
  const entry = source(url);
  const doc = await entry.doc;
  const thumbnail = await renderPage(entry, 1);
  return { pages: doc.numPages, thumbnail };
}

export async function loadPdfPages(url: string): Promise<string[]> {
  const entry = source(url);
  const doc = await entry.doc;
  const urls: string[] = [];
  for (let page = 1; page <= doc.numPages; page++) {
    urls.push(await renderPage(entry, page));
  }
  return urls;
}
