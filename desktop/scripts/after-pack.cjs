// Copies the staged server into resources/server.
const { cpSync, existsSync, rmSync } = require("node:fs");
const { join } = require("node:path");

module.exports = async function afterPack(context) {
  const source = join(context.packager.projectDir, "build", "server");
  if (!existsSync(join(source, "KouServer.exe"))) {
    throw new Error(`server staging is missing: ${source}`);
  }
  const target = join(context.appOutDir, "resources", "server");
  rmSync(target, { recursive: true, force: true });
  cpSync(source, target, { recursive: true });
};
