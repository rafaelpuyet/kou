/** Reads an HTTP body with a hard byte cap: `res.text()` buffers it whole, so a hostile
 * server exhausts memory before any size check. */
export async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`response too large (${declared} bytes > ${maxBytes})`);
  }
  if (res.body === null) return Buffer.from(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) throw new Error(`response exceeded ${maxBytes} bytes`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

const MAX_REDIRECT_HOPS = 5;

interface FetchPublicOptions {
  redirects?: number;
  /** Test seam. */
  fetchFn?: typeof fetch;
}

/** Walks the redirect hops by hand: the count is capped and `authorization`/`cookie` is
 * dropped when the origin changes. No address filtering, by product decision. */
export async function fetchPublic(url: string, init: RequestInit = {}, opts: FetchPublicOptions = {}): Promise<Response> {
  const fetchFn = opts.fetchFn ?? fetch;
  let hops = opts.redirects ?? MAX_REDIRECT_HOPS;
  let current = new URL(url);
  let headers = new Headers(init.headers);
  let origin = current.origin;
  for (;;) {
    const res = await fetchFn(current, { ...init, headers, redirect: "manual" });
    const location = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || location === null) return res;
    if (hops <= 0) throw new Error(`too many redirects at ${current.toString()}`);
    hops -= 1;
    const next = new URL(location, current);
    if (next.origin !== origin) {
      headers = new Headers(headers);
      headers.delete("authorization");
      headers.delete("cookie");
      origin = next.origin;
    }
    // A redirect body is of no use to the caller; release the socket.
    await res.body?.cancel().catch(() => undefined);
    current = next;
  }
}
