import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "p-")), here = import.meta.dirname;
const read = f => { try { return readFileSync(f, "utf8"); } catch (e) { return e.code; } };
const wait = ms => new Promise(r => setTimeout(r, ms));
for (const [name, event, stuck, signals] of [["ctrlc", "c", 1, "SIGTERM,SIGINT"], ["break-default", "break", 1, "SIGTERM,SIGINT"], ["break", "break", 1, "SIGTERM,SIGINT,SIGBREAK"], ["close-default", "close", 1, "SIGTERM,SIGINT"], ["close", "close", 12, "SIGTERM,SIGINT,SIGHUP"]]) {
  const log = join(dir, name);
  const c = spawn("cmd.exe", ["/d", "/s", "/c", `"start /min "x" powershell -NoProfile -ExecutionPolicy Bypass -File "${join(here, "console.ps1")}" "${process.execPath}" "${join(here, "service.mjs")}" "${log}" ${event} ${stuck} ${signals}"`], { windowsVerbatimArguments: true, stdio: "inherit" });
  await new Promise(r => c.once("close", r));
  await wait(event === "close" && stuck > 1 ? 25000 : 9000);
  const lines = read(log).split("\n");
  console.log(`## ${name}\n${lines.slice(0, 4).join("\n")}\n...\n${lines.slice(-4).join("\n")}\n-- ps\n${read(log + ".ps")}`);
}
// child.kill
for (const s of ["SIGTERM", "SIGINT", "SIGBREAK", "SIGHUP"]) {
  const log = join(dir, "kill" + s), c = spawn(process.execPath, [join(here, "service.mjs"), log, 0, "SIGTERM,SIGINT", "x"]);
  await wait(1500); let e = ""; try { e = c.kill(s); } catch (x) { e = x.message; }
  if (e !== true) c.kill();
  console.log("kill", s, e, await new Promise(r => c.once("close", (...a) => r(a))), read(log).split("\n").length);
}
