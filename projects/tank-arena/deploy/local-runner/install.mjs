import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (process.platform !== "linux" || process.getuid() === 0) throw new Error("Install as your Linux user, not root.");
process.umask(0o077);
const home = os.homedir();
const unit = "tank-local.service";
const systemctl = (...args) => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8" }).trim();
if (!["inactive", "failed"].includes(systemctl("show", unit, "--property=ActiveState", "--value"))) {
  throw new Error("Stop tank-local.service before updating.");
}
const root = path.join(home, ".local/share/tank-local/runtime");
const config = path.join(home, ".config/tank-local");
const units = path.join(home, ".config/systemd/user");
const bin = path.join(home, ".local/bin");
const link = path.join(bin, "tank-local");
const entry = path.join(root, "tank-arena/scripts/tank-local.mjs");
const source = path.resolve(import.meta.dirname, "../../..");
const old = fs.lstatSync(link, { throwIfNoEntry: false });
if (old && (!old.isSymbolicLink() || fs.readlinkSync(link) !== entry)) throw new Error("Unrelated tank-local command exists.");
for (const dir of [config, units, bin, root]) fs.mkdirSync(dir, { recursive: true });
for (const dir of ["ai-sandbox/src", "tank-arena/scripts"]) {
  fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const file of fs.readdirSync(path.join(source, dir)).filter(f => f.endsWith(".mjs"))) {
    const dest = path.join(root, dir, file);
    fs.copyFileSync(path.join(source, dir, file), dest);
    fs.chmodSync(dest, 0o600);
  }
}
// systemd and non-interactive WSL sessions may not load the user's Node version manager.
fs.writeFileSync(entry, `#!${process.execPath}\n${fs.readFileSync(entry, "utf8")}`);
fs.chmodSync(entry, 0o700);
if (!old) fs.symlinkSync(entry, link);
fs.copyFileSync(path.join(import.meta.dirname, unit), path.join(units, unit));
fs.chmodSync(path.join(units, unit), 0o600);
systemctl("daemon-reload");
console.log("Installed (stopped). Configure ~/.config/tank-local/runner.env, then run ~/.local/bin/tank-local start.");
