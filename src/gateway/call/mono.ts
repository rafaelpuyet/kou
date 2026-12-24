import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";

/** What a request gets: `stream` takes the first and last byte, both included. */
export interface ServedAudio {
  size: number;
  stream: (start: number, end: number) => Readable;
}

const WAV_HEADER = 44;
/** Each voice keeps the power it had in one ear once it is in both: the sum of the channels by this. */
const LEVEL = Math.SQRT1_2;
/** The same for a decoder, which already halves the sum, in 1/256 dB. */
const OPUS_GAIN = Math.round(20 * Math.log10(LEVEL * 2) * 256);

/** The checksum of an Ogg page, computed with its own field at zero. */
function oggChecksum(page: Buffer): number {
  let crc = 0;
  for (const byte of page) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}

/** The first page of a stereo Ogg Opus file, declared mono: the decoder then mixes the same packets. */
function monoOpusPage(head: Buffer): Buffer | undefined {
  if (head.toString("latin1", 0, 4) !== "OggS" || head[26] !== 1) return undefined;
  const page = Buffer.from(head.subarray(0, 28 + (head[27] ?? 0)));
  const opus = page.subarray(28);
  if (opus.length < 19 || opus.toString("latin1", 0, 8) !== "OpusHead" || opus[9] !== 2 || opus[18] !== 0) return undefined;
  opus[9] = 1;
  opus.writeInt16LE(Math.min(32767, opus.readInt16LE(16) + OPUS_GAIN), 16);
  page.writeUInt32LE(0, 22);
  page.writeUInt32LE(oggChecksum(page), 22);
  return page;
}

function monoWavHeader(head: Buffer, dataBytes: number): Buffer | undefined {
  if (head.length < WAV_HEADER || head.toString("latin1", 0, 4) !== "RIFF" || head.readUInt16LE(22) !== 2) return undefined;
  const header = Buffer.from(head.subarray(0, WAV_HEADER));
  header.writeUInt32LE(36 + dataBytes, 4);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(header.readUInt32LE(24) * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/** Mixes both channels of the 16-bit frames from `first` to `last`. */
async function* mixFrames(path: string, first: number, last: number): AsyncGenerator<Buffer> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of createReadStream(path, { start: WAV_HEADER + first * 4, end: WAV_HEADER + last * 4 + 3 })) {
    const stereo = Buffer.concat([rest, chunk as Buffer]);
    const mono = Buffer.alloc(Math.floor(stereo.length / 4) * 2);
    for (let at = 0; at < mono.length; at += 2) {
      const mixed = Math.round((stereo.readInt16LE(at * 2) + stereo.readInt16LE(at * 2 + 2)) * LEVEL);
      mono.writeInt16LE(Math.max(-32768, Math.min(32767, mixed)), at);
    }
    rest = stereo.subarray(mono.length * 2);
    yield mono;
  }
}

/** A stored call with both voices in one channel, made while it is sent. Any other file goes as it is. */
export async function monoAudio(path: string, size: number): Promise<ServedAudio> {
  const file = await open(path, "r");
  let head: Buffer;
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(300), 0, 300, 0);
    head = buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
  const page = monoOpusPage(head);
  if (page !== undefined) {
    return {
      size,
      stream: (start, end) => Readable.from((async function* () {
        if (start < page.length) yield page.subarray(start, end + 1);
        if (end >= page.length) yield* createReadStream(path, { start: Math.max(start, page.length), end });
      })()),
    };
  }
  const frames = Math.floor((size - WAV_HEADER) / 4);
  const header = monoWavHeader(head, frames * 2);
  if (header !== undefined) {
    return {
      size: WAV_HEADER + frames * 2,
      stream: (start, end) => Readable.from((async function* () {
        if (start < WAV_HEADER) yield header.subarray(start, end + 1);
        if (end < WAV_HEADER) return;
        const from = Math.max(start, WAV_HEADER) - WAV_HEADER;
        const to = end - WAV_HEADER;
        let at = from - from % 2;
        for await (const mono of mixFrames(path, at / 2, Math.floor(to / 2))) {
          yield mono.subarray(Math.max(0, from - at), to - at + 1);
          at += mono.length;
        }
      })()),
    };
  }
  return { size, stream: (start, end) => createReadStream(path, { start, end }) };
}
