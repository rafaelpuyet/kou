// Media in tool results and user messages: plain JSON carries path references,
// `toModelOutput` turns them into file parts, and capabilities decide what the
// model receives directly and what is refused.
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildGuidanceBlocks } from "../agent/guidance.js";
import { allowTools, animatedWebp, IS_WIN, runExecute, withDir } from "../testing/toolkit.js";
import {
  isAudioInputSupported,
  isDocumentInputSupported,
  mediaKind,
  mediaModelOutput,
  supportsModality,
  userMediaParts,
  withMedia,
  type UserMediaPart,
} from "./media.js";
import { withRunScope } from "./run-scope.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WAV = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "latin1");
const MP4 = Buffer.from("....ftypisom....", "latin1");
const OGG = Buffer.from("OggS....", "latin1");
const PDF = Buffer.from("%PDF-1.7\n", "latin1");

function notes(parts: readonly UserMediaPart[]): string[] {
  return parts.flatMap((part) => part.type === "text" ? [part.text] : []);
}

describe("media helpers", () => {
  it("classifies MIME kinds and checks what a model accepts", () => {
    assert.deepEqual(
      ["image/png", "audio/wav", "video/mp4", "application/pdf"].map(mediaKind),
      ["image", "audio", "video", "document"],
    );
    assert.deepEqual(
      [isAudioInputSupported("audio/wav"), isAudioInputSupported("audio/mpeg"), isAudioInputSupported("audio/ogg")],
      [true, true, false],
    );
    assert.deepEqual([isDocumentInputSupported("application/pdf"), isDocumentInputSupported("application/msword")], [true, false]);
    assert.deepEqual(
      [
        supportsModality(undefined, "image"),
        supportsModality({ vision: true, audio: false, video: false }, "image"),
        supportsModality({ vision: true, audio: false, video: false }, "audio"),
        supportsModality({ vision: false, audio: true, video: true }, "video"),
        supportsModality({ vision: false, audio: false, video: false, documents: true }, "document"),
        supportsModality({ vision: false, audio: false, video: false, documents: false }, "image"),
        supportsModality({ vision: false }, "document"),
      ],
      [true, true, false, true, true, false, true],
      "unknown modalities are tried optimistically and only false refuses",
    );
  });

  it("turns media references into content parts with file bytes, or notes a missing file", () =>
    withDir("kou-media-", async (dir) => {
      const pic = join(dir, "pic.png");
      await writeFile(pic, PNG);
      const refs = withMedia({ path: "pic.png", bytes: PNG.byteLength }, [{ path: pic, mime: "image/png" }]);
      assert.deepEqual(refs.media, [{ path: pic, mime: "image/png" }]);
      const output = await mediaModelOutput({ output: refs });
      assert.equal(output.type, "content");
      const value = (output as { value: Array<Record<string, unknown>> }).value;
      assert.deepEqual(value[0], { type: "text", text: JSON.stringify({ path: "pic.png", bytes: PNG.byteLength }) });
      assert.deepEqual([value[1]?.type, value[1]?.mediaType, value[1]?.filename], ["file", "image/png", pic]);
      assert.deepEqual([...(value[1]?.data as { data: Uint8Array }).data], [...PNG]);
      const missing = await mediaModelOutput({ output: withMedia({ path: "gone.png" }, [{ path: join(dir, "gone.png"), mime: "image/png" }]) });
      assert.match(String((missing as { value: Array<Record<string, unknown>> }).value[1]?.text), /media file is no longer available/);
      assert.deepEqual(await mediaModelOutput({ output: "plain" }), { type: "text", value: "plain" });
      assert.deepEqual(await mediaModelOutput({ output: { ok: true } }), { type: "json", value: { ok: true } });
    }));

  it("attaches supported user attachments and leaves a per-file note for every unsupported one", () =>
    withDir("kou-media-", async (dir) => {
      await writeFile(join(dir, "pic.png"), PNG);
      await writeFile(join(dir, "note.wav"), WAV);
      await writeFile(join(dir, "clip.mp4"), MP4);
      await writeFile(join(dir, "voice.ogg"), OGG);
      await writeFile(join(dir, "doc.pdf"), PDF);
      const text =
        "[file pic.png (image/png)] [file note.wav (audio/wav)] [file clip.mp4 (video/mp4)] " +
        "[file voice.ogg (audio/ogg)] [file doc.pdf (application/pdf)] [file gone.png (image/png)] what is this?";
      const all = await userMediaParts(dir, text, { vision: true, audio: true, video: true, documents: true });
      assert.deepEqual(
        all.flatMap((part) => part.type === "text" ? [] : [[part.type, part.mediaType]]),
        [["file", "image/png"], ["file", "audio/wav"], ["file", "video/mp4"], ["file", "application/pdf"]],
      );
      const allNotes = notes(all);
      assert.ok(allNotes.some((note) => /voice\.ogg.*audio input format is not supported/.test(note)));
      assert.ok(allNotes.some((note) => /gone\.png.*not available/.test(note)));

      const imageOnly = await userMediaParts(dir, text, { vision: true, audio: false, video: false, documents: false });
      assert.deepEqual(
        imageOnly.flatMap((part) => part.type === "text" ? [] : [part.type]),
        ["file"],
      );
      assert.ok(notes(imageOnly).some((note) => /note\.wav.*audio input is not supported by the active model/.test(note)));

      const none = await userMediaParts(dir, text, { vision: false, audio: false, video: false, documents: false });
      assert.deepEqual(none.flatMap((part) => part.type === "text" ? [] : [part.type]), []);
      assert.ok(notes(none).some((note) => /pic\.png.*image input is not supported by the active model/.test(note)));
      assert.ok(notes(none).some((note) => /doc\.pdf.*document input is not supported by the active model/.test(note)));
      const unknown = await userMediaParts(dir, text, undefined);
      assert.deepEqual(
        unknown.flatMap((part) => part.type === "text" ? [] : [[part.type, part.mediaType]]),
        [["file", "image/png"], ["file", "audio/wav"], ["file", "video/mp4"], ["file", "application/pdf"]],
        "unknown capabilities try every supported attachment",
      );
      assert.equal(unknown.length > 0, true);
    }));

  it("keeps user attachments inside the readable roots", () =>
    withDir("kou-media-roots-", async (dir) => {
      const root = join(dir, "root");
      const outside = join(dir, "outside");
      await mkdir(root, { recursive: true });
      await mkdir(outside, { recursive: true });
      await writeFile(join(root, "ok.png"), PNG);
      await writeFile(join(outside, "secret.png"), PNG);
      await symlink(outside, join(root, "link"), IS_WIN ? "junction" : "dir");
      const text =
        `[file ${join(root, "ok.png")} (image/png)] ` +
        `[file ${join(root, "link", "secret.png")} (image/png)] ` +
        `[file ${join(outside, "secret.png")} (image/png)] see`;
      const parts = await userMediaParts(dir, text, { vision: true, audio: false, video: false }, [root]);
      assert.deepEqual(parts.flatMap((part) => part.type === "text" ? [] : [part.type]), ["file"]);
      assert.equal(notes(parts).filter((note) => /outside the readable roots/.test(note)).length, 2);
    }));
});

describe("read with media and conditional vision", () => {
  it("reads images, audio, video and PDF directly when the model supports them, and refuses unsupported formats", () =>
    withDir("kou-media-", async (dir) => {
      await writeFile(join(dir, "pic.png"), PNG);
      await writeFile(join(dir, "note.wav"), WAV);
      await writeFile(join(dir, "clip.mp4"), MP4);
      await writeFile(join(dir, "voice.ogg"), OGG);
      await writeFile(join(dir, "doc.pdf"), PDF);
      const tools = allowTools(dir, { capabilities: { vision: true, audio: true, video: true, documents: true } });
      const image = (await runExecute(tools["read"], { path: "pic.png" })) as { mime: string; bytes: number; media?: Array<{ path: string; mime: string }> };
      assert.deepEqual([image.mime, image.bytes, image.media], ["image/png", PNG.byteLength, [{ path: join(dir, "pic.png"), mime: "image/png" }]]);
      const audio = (await runExecute(tools["read"], { path: "note.wav" })) as { mime: string; media?: Array<{ mime: string }> };
      assert.deepEqual([audio.mime, audio.media?.[0]?.mime], ["audio/wav", "audio/wav"]);
      const video = (await runExecute(tools["read"], { path: "clip.mp4" })) as { mime: string; media?: Array<{ mime: string }> };
      assert.deepEqual([video.mime, video.media?.[0]?.mime], ["video/mp4", "video/mp4"]);
      const document = (await runExecute(tools["read"], { path: "doc.pdf" })) as {
        mime: string;
        bytes: number;
        content?: unknown;
        media?: Array<{ path: string; mime: string }>;
      };
      assert.deepEqual(
        [document.mime, document.bytes, document.content, document.media],
        ["application/pdf", PDF.byteLength, undefined, [{ path: join(dir, "doc.pdf"), mime: "application/pdf" }]],
      );
      await assert.rejects(runExecute(tools["read"], { path: "voice.ogg" }), /audio input format is not supported \(audio\/ogg\); use wav or mp3/);
      await writeFile(join(dir, "anim.webp"), animatedWebp());
      const animated = (await runExecute(tools["read"], { path: "anim.webp" })) as { media?: unknown; note?: string };
      assert.equal(animated.media, undefined);
      assert.match(animated.note ?? "", /animated/);
      await writeFile(join(dir, "broken.png"), Buffer.from("not an image"));
      await assert.rejects(runExecute(tools["read"], { path: "broken.png" }), /unsupported image/);
      assert.equal(tools["vision_analyze"], undefined, "there is no separate image-analysis tool");
    }));

  it("refuses each modality the active model cannot accept, including PDF, with a clear error", () =>
    withDir("kou-media-", async (dir) => {
      await writeFile(join(dir, "pic.png"), PNG);
      await writeFile(join(dir, "note.wav"), WAV);
      await writeFile(join(dir, "doc.pdf"), PDF);
      const textOnly = allowTools(dir, { capabilities: { vision: false, audio: false, video: false, documents: false } });
      await assert.rejects(runExecute(textOnly["read"], { path: "pic.png" }), /image input is not supported by the active model \(image\/png\)/);
      await assert.rejects(runExecute(textOnly["read"], { path: "note.wav" }), /audio input is not supported by the active model \(audio\/wav\)/);
      await assert.rejects(runExecute(textOnly["read"], { path: "doc.pdf" }), /document input is not supported by the active model \(application\/pdf\)/);
      const unknown = allowTools(dir);
      const optimistic = (await runExecute(unknown["read"], { path: "pic.png" })) as { media?: Array<{ mime: string }> };
      assert.equal(optimistic.media?.[0]?.mime, "image/png", "unknown capabilities try the image");
      assert.equal(textOnly["vision_analyze"], undefined);
      const scoped = await withRunScope(
        { sendRef: { used: false, silent: false }, capabilities: { vision: true, audio: false, video: false } },
        () => runExecute(textOnly["read"], { path: "pic.png" }),
      ) as { media?: Array<{ mime: string }> };
      assert.equal(scoped.media?.[0]?.mime, "image/png", "the run's chosen model decides, not the boot default");
    }));

  it("mentions media and computer actions in the guidance without a separate vision tool", () => {
    const guide = buildGuidanceBlocks({ tools: ["read", "search_files", "computer", "browser"] }).join("\n");
    for (const pattern of [/`read` also opens images, audio and video/, /actions` \(click, double_click, drag, move, scroll, keypress, type, wait, screenshot\)/, /action `handoff`/]) {
      assert.match(guide, pattern);
    }
    assert.doesNotMatch(guide, /vision_analyze|vision model/);
  });
});
