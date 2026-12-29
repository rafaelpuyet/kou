// Runs the real Windows clipboard calls in a window station of its own, never on the person's clipboard.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { it } from "node:test";
import { offerClipboardText, putClipboardText, restoreClipboard, saveClipboard, serveClipboardText, type SavedClipboard } from "./clipboard.js";

const TEXT = 13;

function isolate(): { register(name: string): number } {
  const koffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
  const user32 = koffi.load("user32.dll");
  const station = user32.func("uintptr_t __stdcall CreateWindowStationW(str16 name, uint32 flags, uint32 access, void *security)")(null, 0, 0x37f, null);
  assert.notEqual(user32.func("int __stdcall SetProcessWindowStation(uintptr_t station)")(station), 0);
  const desktop = user32.func("uintptr_t __stdcall CreateDesktopW(str16 name, void *device, void *mode, uint32 flags, uint32 access, void *security)")("test", null, null, 0, 0x1ff, null);
  assert.notEqual(user32.func("int __stdcall SetThreadDesktop(uintptr_t desktop)")(desktop), 0);
  const name = Buffer.alloc(256);
  const current = user32.func("uintptr_t __stdcall GetProcessWindowStation()")();
  user32.func("int __stdcall GetUserObjectInformationW(uintptr_t object, int index, void *info, uint32 size, void *needed)")(current, 2, name, 256, null);
  assert.doesNotMatch(name.toString("utf16le"), /^(WinSta0|\0)/);
  // The station can outlive a run, with whatever that run left in it.
  assert.notEqual(user32.func("int __stdcall OpenClipboard(uintptr_t window)")(0), 0);
  user32.func("int __stdcall EmptyClipboard()")();
  user32.func("int __stdcall CloseClipboard()")();
  return { register: user32.func("uint32 __stdcall RegisterClipboardFormatW(str16 name)") };
}

it("lends the clipboard and gives back text, images and cut files exactly as they were", { skip: process.platform !== "win32" }, () => {
  const { register } = isolate();
  const save = (): SavedClipboard => {
    const saved = saveClipboard();
    assert.ok(saved);
    return saved;
  };
  const textNow = (): string | null => saveClipboard()?.formats.find((entry) => entry.format === TEXT)?.data.toString("utf16le") ?? null;
  const copy = (formats: SavedClipboard["formats"]): void => {
    assert.equal(putClipboardText("placeholder", save()), true);
    assert.equal(restoreClipboard({ sequence: 0, formats }), true);
  };
  const image = Buffer.alloc(40 + 16);
  image.writeUInt32LE(40, 0);
  image.writeInt32LE(2, 4);
  image.writeInt32LE(2, 8);
  image.writeUInt16LE(1, 12);
  image.writeUInt16LE(32, 14);
  const files = Buffer.concat([Buffer.from([20, ...Array(15).fill(0), 1, 0, 0, 0]), Buffer.from("C:\\a.txt\0\0", "utf16le")]);
  const contents: Array<SavedClipboard["formats"]> = [
    [],
    [{ format: TEXT, data: Buffer.from("antes\0", "utf16le") }, { format: register("HTML Format"), data: Buffer.from("<b>antes</b>\0") }],
    [{ format: 8, data: image }],
    [{ format: 15, data: files }, { format: register("Preferred DropEffect"), data: Buffer.from([2, 0, 0, 0]) }],
  ];
  for (const formats of contents) {
    copy(formats);
    const before = save();
    assert.equal(putClipboardText("uno\ndos", before), true);
    // A program that watches the clipboard reads it before the paste: it gets nothing, and it is no receipt.
    assert.equal(textNow(), null);
    assert.equal(serveClipboardText(), false);
    offerClipboardText();
    const lent = save().formats;
    assert.equal(serveClipboardText(), true);
    assert.equal(lent.find((entry) => entry.format === TEXT)?.data.toString("utf16le"), "uno\r\ndos\0");
    assert.ok(lent.some((entry) => entry.format === register("ExcludeClipboardContentFromMonitorProcessing")));
    assert.equal(restoreClipboard(before), true);
    assert.deepEqual(save().formats, before.formats);
  }

  const old = save();
  copy([{ format: TEXT, data: Buffer.from("nuevo\0", "utf16le") }]);
  const newer = save();
  assert.equal(putClipboardText("dictado", old), false);
  assert.equal(restoreClipboard(old), true);
  assert.deepEqual(save().formats, newer.formats);

  copy([{ format: 0x201, data: Buffer.alloc(4) }]);
  assert.equal(saveClipboard(), null);
});
