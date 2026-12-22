// Copies the staged server (compiled harness + production node_modules + node.exe copy)
// into resources/server. electron-builder's extraResources skips node_modules, so this
// runs after packing instead; symlinks are dereferenced so the install is self-contained.
const { cpSync, existsSync, rmSync } = require("node:fs");
const { join } = require("node:path");

module.exports = async function afterPack(context) {
  const source = join(context.packager.projectDir, "build", "server");
  if (!existsSync(join(source, "dist", "index.js"))) {
    throw new Error(`server staging is missing: ${source}`);
  }
  const target = join(context.appOutDir, "resources", "server");
  rmSync(target, { recursive: true, force: true });
  cpSync(source, target, { recursive: true, dereference: true });
  if (!existsSync(join(target, "KouServer.exe"))) {
    throw new Error("packaged server is missing KouServer.exe");
  }
  if (!existsSync(join(target, "node_modules", "@kou", "protocol", "dist", "index.js"))) {
    throw new Error("packaged server is missing @kou/protocol");
  }
};
