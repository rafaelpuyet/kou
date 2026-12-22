import { it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { until, withDir } from "../../testing/toolkit.js";
import { createSession } from "../../session/sessions.js";
import { auth, rig, type Rig } from "../push-test-helpers.js";

it("recovers an accepted message before dispatch and deduplicates lost receipts after restart", async () => {
  await withDir("kou-push-receipts-", async (dir) => {
    const send = (r: Rig, text: string) => fetch(`${r.base}/message`, {
      method: "POST", headers: { ...auth(r.token), "content-type": "application/json" },
      body: JSON.stringify({ text, deliveryId: "a".repeat(32) }),
    });
    const upload = (r: Rig) => fetch(`${r.base}/upload?name=file.txt&deliveryId=${"b".repeat(32)}`, {
      method: "POST", headers: { ...auth(r.token), "content-type": "text/plain" }, body: "payload",
    });
    const first = await rig(dir, { dataDir: dir });
    first.channel.receive(async () => {});
    assert.equal((await send(first, "test")).status, 202);
    const receipt = await (await upload(first)).json() as { path: string };
    first.channel.events.pushMany([{ kind: "user", text: "not yet dispatched" }]);
    first.close();

    const second = await rig(dir, { dataDir: dir });
    const seen: string[] = [];
    second.channel.receive(async (message) => { seen.push(message.text); });
    try {
      await until(() => seen.length === 1);
      assert.equal((await send(second, "test")).status, 202);
      assert.equal((await send(second, "changed")).status, 409);
      const repeated = await (await upload(second)).json() as { path: string };
      assert.equal(repeated.path, receipt.path);
      assert.equal(readFileSync(repeated.path, "utf8"), "payload");
      assert.deepEqual(seen, ["not yet dispatched"]);
      assert.ok(!second.channel.events.pending().some(event => event.kind === "user"));
    } finally {
      second.close();
    }
  });
});

it("a file from the phone lands in the inbox and reaches the agent with its path", async () => {
  await withDir("kou-push-upload-", async (dir) => {
    const r = await rig(dir, { dataDir: dir });
    const seen: string[] = [];
    r.channel.receive(async (incoming) => {
      seen.push(incoming.text);
    });
    const res = await fetch(`${r.base}/upload?name=foto.jpg&caption=mira%20esto`, {
      method: "POST",
      headers: { ...auth(r.token), "content-type": "image/jpeg" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    assert.equal(res.status, 202);
    const body = (await res.json()) as { path: string };
    assert.ok(body.path.includes("inbox") && body.path.endsWith("-foto.jpg"), "the file gets a unique name in the inbox");
    assert.match(seen[0] ?? "", /^\[file .*foto\.jpg \(image\/jpeg\)\] mira esto$/, "the agent gets a path, not a blob");
    const history = await (await fetch(`${r.base}/history`, { headers: auth(r.token) })).json() as {
      messages: Array<{ text: string; attachment: { path: string; mime: string } }>;
    };
    assert.equal(history.messages[0]?.text, "mira esto");
    assert.deepEqual([history.messages[0]?.attachment.path, history.messages[0]?.attachment.mime], [body.path, "image/jpeg"]);
    const pending = await (await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) })).json() as {
      events: Array<{ text: string; attachment: { path: string } }>;
    };
    assert.equal(pending.events[0]?.text, "mira esto");
    assert.equal(pending.events[0]?.attachment.path, body.path);
    r.close();
  });
});
it("a capture with a voice note lands as one message in the chosen session", async () => {
  await withDir("kou-push-compose-", async (dir) => {
    const r = await rig(dir, { dataDir: dir, transcribe: async () => "  abrí esta pestaña  " });
    const target = createSession(dir, "Trabajo");
    const seen: Array<{ text: string; sessionId: string }> = [];
    r.channel.receive(async (incoming) => {
      seen.push({ text: incoming.text, sessionId: incoming.sessionId ?? "" });
    });

    const form = new FormData();
    form.set("sessionId", target.id);
    form.set("text", "mirá esto");
    form.set("image", new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), "captura.png");
    form.set("audio", new Blob([new Uint8Array([4, 5, 6])], { type: "audio/wav" }), "voice.wav");
    const res = await fetch(`${r.base}/compose`, {
      method: "POST",
      headers: auth(r.token),
      body: form,
    });
    assert.equal(res.status, 202);
    const body = (await res.json()) as { attachments: Array<{ path: string; mime: string }> };
    assert.deepEqual(body.attachments.map((item) => item.mime), ["image/png", "audio/wav"]);
    await until(() => seen.length > 0);
    assert.equal(seen[0]?.sessionId, target.id);
    assert.match(
      seen[0]?.text ?? "",
      /^\[file .*captura\.png \(image\/png\)\] \[audio .*voice\.wav \(transcribed\)\]: abrí esta pestaña mirá esto$/,
    );

    const history = (await (
      await fetch(`${r.base}/history?sessionId=${encodeURIComponent(target.id)}`, { headers: auth(r.token) })
    ).json()) as {
      messages: Array<{ text: string; attachment: { path: string }; attachments: Array<{ path: string; mime: string }> }>;
    };
    assert.equal(history.messages[0]?.text, "abrí esta pestaña mirá esto");
    assert.deepEqual(
      history.messages[0]?.attachments.map((item) => item.mime),
      ["image/png", "audio/wav"],
    );
    // A capture without audio is still one image message with its caption.
    const plain = new FormData();
    plain.set("text", "qué ves acá");
    plain.set("image", new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), "captura.png");
    const plainRes = await fetch(`${r.base}/compose`, { method: "POST", headers: auth(r.token), body: plain });
    assert.equal(plainRes.status, 202);
    await until(() => seen.length > 1);
    assert.match(seen[1]?.text ?? "", /^\[file .*captura\.png \(image\/png\)\] qué ves acá$/);
    r.close();
  });
});
it("an audio from the phone reaches the agent transcribed, in one line with its path", async () => {
  await withDir("kou-push-audio-", async (dir) => {
    const r = await rig(dir, { dataDir: dir, transcribe: async () => "  hola, ¿me escuchás?  " });
    const seen: string[] = [];
    r.channel.receive(async (incoming) => {
      seen.push(incoming.text);
    });

    const res = await fetch(`${r.base}/upload?name=voice.ogg`, {
      method: "POST",
      headers: { ...auth(r.token), "content-type": "audio/ogg" },
      body: new Uint8Array([79, 103, 103, 83]),
    });
    assert.equal(res.status, 202, "the phone gets its answer before the transcription is done");
    const saved = (await res.json()) as { path: string };
    await until(() => seen.length > 0);

    assert.deepEqual(
      seen,
      [`[audio ${saved.path} (transcribed)]: hola, ¿me escuchás?`],
      "one line: the path and what was said, already trimmed",
    );
    r.close();
    const reopened = await rig(dir, { dataDir: dir });
    try {
      const history = (await (await fetch(`${reopened.base}/history`, { headers: auth(reopened.token) })).json()) as {
        messages: Array<{ text: string; attachment: unknown }>;
      };
      assert.deepEqual(history.messages[0]?.text, "hola, ¿me escuchás?");
      assert.deepEqual(history.messages[0]?.attachment, { path: saved.path, mime: "audio/ogg", name: basename(saved.path) });
    } finally {
      reopened.close();
    }
  });
});
it("recovers an accepted voice note after restart and treats retries as one note", async () => {
  await withDir("kou-push-voice-retry-", async (dir) => {
    const id = "8e989a119124481fa6b9095cfcc926a5";
    const upload = (r: Rig) => fetch(`${r.base}/upload?name=voice.wav&uploadId=${id}`, {
      method: "POST",
      headers: { ...auth(r.token), "content-type": "audio/wav" },
      body: new Uint8Array([82, 73, 70, 70]),
    });
    let started = 0;
    const first = await rig(dir, { dataDir: dir, transcribe: () => {
      started++;
      return new Promise(() => undefined);
    } });
    first.channel.receive(async () => assert.fail("The interrupted run never reached the agent"));
    const accepted = await upload(first);
    assert.equal(accepted.status, 202);
    const saved = await accepted.json() as { path: string };
    await until(() => started === 1);
    const repeated = await upload(first);
    assert.equal(repeated.status, 202);
    assert.equal((await repeated.json() as { path: string }).path, saved.path);
    assert.equal(started, 1);
    first.close();

    const reopened = await rig(dir, { dataDir: dir, transcribe: async () => "recuperado" });
    const seen: string[] = [];
    reopened.channel.receive(async (incoming) => { seen.push(incoming.text); });
    try {
      await until(() => seen.length === 1);
      assert.deepEqual(seen, [`[audio ${saved.path} (transcribed)]: recuperado`]);
      const afterRestart = await upload(reopened);
      assert.equal(afterRestart.status, 202);
      assert.equal((await afterRestart.json() as { path: string }).path, saved.path);
      assert.equal(reopened.channel.events.since(0).filter((e) => e.kind === "user").length, 1);
    } finally { reopened.close(); }
  });
});
it("replays a saved voice message only if its agent turn had not started", async () => {
  await withDir("kou-push-voice-dispatch-", async (dir) => {
    const first = await rig(dir, { dataDir: dir, transcribe: async () => new Promise(() => undefined) });
    first.channel.receive(async () => assert.fail("Transcription does not complete in this process"));
    const ready = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const started = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    for (const uploadId of [ready, started]) {
      const response = await fetch(`${first.base}/upload?name=voice.wav&uploadId=${uploadId}`, {
        method: "POST",
        headers: { ...auth(first.token), "content-type": "audio/wav" },
        body: new Uint8Array([82, 73, 70, 70]),
      });
      assert.equal(response.status, 202);
      const { path } = await response.json() as { path: string };
      const event = first.channel.events.push({ kind: "user", text: `[audio ${path} (transcribed)]: ${uploadId}`, uploadId });
      if (uploadId === started) {
        first.channel.turnStatus({ turnId: "already-started", state: "started", sourceMessage: `push-${event.id}` });
      }
    }
    first.close();

    const reopened = await rig(dir, { dataDir: dir, transcribe: async () => assert.fail("The note was already transcribed") });
    const seen: string[] = [];
    reopened.channel.receive(async (incoming) => { seen.push(incoming.text); });
    try {
      await until(() => [ready, started].every((id) => !existsSync(join(dir, "push", "voice-uploads", `${id}.json`))));
      assert.equal(seen.length, 1);
      assert.ok(seen[0]?.endsWith(ready));
      const events = reopened.channel.events.since(0);
      assert.equal(events.filter((e) => e.kind === "user").length, 2);
      assert.ok(events.some((e) => e.kind === "turn-status" && e.turnId === "already-started" && e.state === "failed"));
    } finally { reopened.close(); }
  });
});
it("a transcription that fails leaves the file and says so, without breaking the turn", async () => {
  await withDir("kou-push-audio-fail-", async (dir) => {
    const r = await rig(dir, {
      dataDir: dir,
      transcribe: async () => {
        throw new Error("provider down");
      },
    });
    const seen: string[] = [];
    r.channel.receive(async (incoming) => {
      seen.push(incoming.text);
    });

    const res = await fetch(`${r.base}/upload?name=voice.ogg`, {
      method: "POST",
      headers: { ...auth(r.token), "content-type": "audio/ogg" },
      body: new Uint8Array([79, 103, 103, 83]),
    });
    const saved = (await res.json()) as { path: string };
    await until(() => seen.length > 0);
    assert.deepEqual(seen, [`[audio ${saved.path} (untranscribed)]`], "the path still arrives, and it says why");
    assert.ok(readFileSync(saved.path).length > 0, "the audio is in the inbox all the same");
    r.close();

    // A blank transcription is not text either: it is still reported.
    const blank = await rig(join(dir, "blank"), { dataDir: join(dir, "blank"), transcribe: async () => "   " });
    const heard: string[] = [];
    blank.channel.receive(async (incoming) => {
      heard.push(incoming.text);
    });
    const second = await fetch(`${blank.base}/upload?name=mudo.m4a`, {
      method: "POST",
      headers: { ...auth(blank.token), "content-type": "audio/mp4" },
      body: new Uint8Array([1, 2, 3]),
    });
    const silentSaved = (await second.json()) as { path: string };
    await until(() => heard.length > 0);
    assert.deepEqual(heard, [`[audio ${silentSaved.path} (untranscribed)]`]);
    blank.close();
  });
});
it("three marked photos travel in one message as a gallery", async () => {
  await withDir("kou-push-gallery-", async (dir) => {
    const r = await rig(dir, { dataDir: dir });
    r.channel.receive(async () => {});

    const paths = ["uno.jpg", "dos.jpg", "tres.jpg"].map((name) => join(dir, name));
    for (const path of paths) writeFileSync(path, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]));
    const out = { user: "owner", channel: "push", text: "caption" };
    const missing = join(dir, "missing.jpg");
    assert.equal(await r.channel.send({ ...out, attachment: { path: missing } }), "failed");
    assert.equal(await r.channel.sendBubbles({ ...out, bubbles: [{ text: "", media: paths }, { text: "", media: [missing] }] }), "failed");
    assert.equal(r.channel.events.since(0).some(event => event.kind === "message"), false);
    assert.deepEqual(readdirSync(join(dir, "inbox")), []);
    const text = ["mirá", ...paths.map((p) => `MEDIA:${p}`)].join(String.fromCharCode(10));
    await r.channel.send({ user: "owner", channel: "push", text });

    const last = r.channel.events.since(0).filter((e) => e.kind === "message").at(-1);
    const gallery = last?.kind === "message" ? (last.attachments ?? []) : [];
    assert.equal(gallery.length, 3, "all three travel together");
    assert.deepEqual(
      gallery.map((a) => a.name),
      ["uno.jpg", "dos.jpg", "tres.jpg"],
      "and in the order they were marked",
    );
    assert.equal(last?.kind === "message" ? last.text : "", "mirá", "the marker does not reach the person");
    assert.equal(
      last?.kind === "message" ? last.attachment : undefined,
      undefined,
      "with several photos the first is not repeated as a single attachment",
    );
    r.close();
  });
});
it("the file the phone sent comes back as it was, and nothing else on disk does", async () => {
  await withDir("kou-push-media-", async (dir) => {
    const r = await rig(dir, { dataDir: dir });
    r.channel.receive(async () => {});

    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const uploaded = await fetch(`${r.base}/upload?name=foto.jpg`, {
      method: "POST",
      headers: { ...auth(r.token), "content-type": "image/jpeg" },
      body: bytes,
    });
    const saved = (await uploaded.json()) as { path: string; media: string };
    assert.equal(saved.media, `/media?path=${encodeURIComponent(saved.path)}`, "the upload says where to look at it");

    const served = await fetch(`${r.base}${saved.media}`, { headers: auth(r.token) });
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("content-type"), "image/jpeg");
    assert.deepEqual([...(new Uint8Array(await served.arrayBuffer()))], [...bytes], "the same bytes, not a copy that degrades");

    const outside = join(dir, "kou.db");
    const refused = await fetch(`${r.base}/media?path=${encodeURIComponent(outside)}`, { headers: auth(r.token) });
    assert.equal(refused.status, 403, "an authenticated phone still cannot read the server's disk");

    const traversal = `${join(dir, "inbox")}/../kou.db`;
    const sneaky = await fetch(`${r.base}/media?path=${encodeURIComponent(traversal)}`, { headers: auth(r.token) });
    assert.equal(sneaky.status, 403, "getting out of the inbox with dots does not work either");

    const missing = await fetch(`${r.base}/media?path=${encodeURIComponent(join(dir, "inbox", "no-existe.jpg"))}`, {
      headers: auth(r.token),
    });
    assert.equal(missing.status, 404, "a file that is not there is not a server error");

    assert.equal((await fetch(`${r.base}${saved.media}`)).status, 401, "and not without its token");
    r.close();
  });
});
it("streams a call as transcript, text deltas and one WAV per sentence", () =>
  withDir("kou-push-call-", async (dir) => {
    const r = await rig(dir, { dataDir: dir, transcribe: async () => "hola, ¿cómo estás?" });
    const spoken: string[] = [];
    r.channel.configureCall({
      turn: async (_text, run) => {
        run.onTextDelta("Hola. ");
        run.onTextDelta("Te escucho. ");
        return "Hola. Te escucho.";
      },
      speak: async (sentence) => {
        spoken.push(sentence);
        return new Uint8Array([82, 73, 70, 70]);
      },
    });
    const res = await fetch(`${r.base}/call?name=llamada.m4a`, {
      method: "POST",
      headers: { ...auth(r.token), "content-type": "audio/mp4" },
      body: new Uint8Array([1, 2, 3]),
    });
    assert.equal(res.status, 200);
    const events = (await res.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; text?: string; delta?: string; data?: string });
    assert.deepEqual(
      events.map((e) => e.type),
      ["transcript", "text", "text", "audio", "audio", "done"],
      "the transcript, the deltas and the voice arrive in order",
    );
    assert.deepEqual(spoken, ["Hola.", "Te escucho."], "one sentence per voice chunk");
    assert.equal(events.at(-1)?.text, "Hola. Te escucho.");
    assert.equal(Buffer.from(events.find((e) => e.type === "audio")?.data ?? "", "base64").length, 4);
    r.close();
  }));
it("lists pending tasks with the session that owns them", () =>
  withDir("kou-push-todos-", async (dir) => {
    mkdirSync(join(dir, "todo"), { recursive: true });
    const now = "2026-12-01T00:00:00.000Z";
    writeFileSync(
      join(dir, "todo", "items.json"),
      JSON.stringify({
        next_id: 3,
        items: [
          { id: "t-1", title: "Plan the week", due: "2026-12-20", sessionId: "s-2", createdAt: now, updatedAt: now },
          { id: "t-2", title: "Legacy item", createdAt: now, updatedAt: now },
        ],
      }),
    );
    const r = await rig(dir, { dataDir: dir });
    try {
      const response = await fetch(`${r.base}/todos`, { headers: auth(r.token) });
      assert.equal(response.status, 200);
      const body = (await response.json()) as { items: Array<Record<string, unknown>> };
      assert.deepEqual(
        body.items.map(({ id, sessionId }) => [id, sessionId]),
        [["t-1", "s-2"], ["t-2", undefined]],
        "clients group tasks by session and keep legacy items without one",
      );
    } finally {
      r.close();
    }
  }));
