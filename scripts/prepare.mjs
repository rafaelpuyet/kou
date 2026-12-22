import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The product folder can be used on Windows, Linux or Docker. node_modules binaries do not
// work across systems, so the platform they were installed for is marked and they are
// reinstalled automatically when it changes.

const root = process.cwd();
const marker = `node${process.versions.node.split(".")[0]}-${process.platform}-${process.arch}`;
const stamp = join(root, "node_modules", ".kou-platform");

// A source checkout does not carry the protocol build, and building it needs the dev dependencies.
const needsBuild = !existsSync(join(root, "packages", "protocol", "dist", "index.js"));

if (!needsBuild && existsSync(stamp) && readFileSync(stamp, "utf8").trim() === marker) process.exit(0);

process.stdout.write(`[deps] installing dependencies for ${marker}\n`);
const npm = (...args) =>
  execFileSync("npm", args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
npm("ci", ...(needsBuild ? [] : ["--omit=dev"]));
if (needsBuild) npm("run", "build", "-w", "@kou/protocol");
mkdirSync(join(root, "node_modules"), { recursive: true });
writeFileSync(stamp, `${marker}\n`);
