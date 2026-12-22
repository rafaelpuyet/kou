// The guards around an HTTP response: a cap that trusts the stream and not the
// announced length, and a redirect that never carries the credential cross-origin.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetchPublic, readCapped } from "./context/context.js";

const plain = (body: string): Response =>
  new Response(body, { status: 200, headers: { "content-type": "text/plain" } });

describe("http guards", () => {
  it("caps the body while reading, ignores the announced length and drops the credential cross-origin", async () => {
    assert.equal((await readCapped(new Response("hello"), 100)).toString("utf-8"), "hello");
    await assert.rejects(
      () => readCapped(new Response("hello", { headers: { "content-length": "1000" } }), 10),
      /too large/,
    );
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => {
        for (let i = 0; i < 10; i++) c.enqueue(new Uint8Array(100));
        c.close();
      },
    });
    await assert.rejects(() => readCapped(new Response(stream), 250), /exceeded/);

    const seen: Headers[] = [];
    const redirecting = (async (_input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      return seen.length === 1
        ? new Response(null, { status: 302, headers: { location: "https://cdn.example/x" } })
        : plain("landed");
    }) as unknown as typeof fetch;
    const res = await fetchPublic(
      "http://example.com/",
      { headers: { authorization: "Bearer secret", accept: "text/html" } },
      { fetchFn: redirecting },
    );
    assert.equal(await res.text(), "landed");
    assert.deepEqual(
      [seen[0]?.get("authorization"), seen[1]?.get("authorization"), seen[1]?.get("accept")],
      ["Bearer secret", null, "text/html"],
    );

    const loop = (async () =>
      new Response(null, { status: 302, headers: { location: "http://example.com/loop" } })) as unknown as typeof fetch;
    await assert.rejects(() => fetchPublic("http://example.com/", {}, { fetchFn: loop }), /too many redirects/);
  });
});
