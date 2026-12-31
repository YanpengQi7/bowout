import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const file = name => fileURLToPath(new URL(name, import.meta.url));
const wait = ms => new Promise(r => setTimeout(r, ms));

/** Runs a service in a console window of its own, does `event` to it, and returns what it wrote to a file and what the window showed. */
async function inConsole(event, signals) {
  const folder = mkdtempSync(join(tmpdir(), "bowout-")), log = join(folder, "log"), screen = join(folder, "screen"), service = join(folder, "service.mjs");
  writeFileSync(log, "");
  writeFileSync(service, `
    import { appendFileSync } from "node:fs";
    import { bowout } from ${JSON.stringify(new URL("../src/index.mjs", import.meta.url).href)};
    const note = text => appendFileSync(${JSON.stringify(log)}, text + "\\n");
    bowout({ limit: "4s", signals: ${JSON.stringify(signals)} })
      .step("save", async () => { await new Promise(r => setTimeout(r, 1000)); note("saved"); })
      .step("数据库", () => { throw new Error("连接失败"); });
    process.on("exit", code => note("exit " + code));
    setInterval(() => {}, 1000);
    note("ready");`);
  try {
    const script = `start "bowout" /min powershell -NoProfile -ExecutionPolicy Bypass -File "${file("windows-console.ps1")}" "${process.execPath}" "${service}" "${log}" "${screen}" ${event}`;
    spawn("cmd.exe", ["/d", "/s", "/c", `"${script}"`], { windowsVerbatimArguments: true, stdio: "ignore" });
    const read = path => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
    const done = () => /exit/.test(read(log)) && (event !== "ctrl-c" || read(screen).endsWith("end\n"));
    for (let i = 0; i < 300 && !done(); i++) await wait(100);
    console.error("DEBUG", event, JSON.stringify([read(log), read(log + ".trace"), read(log + ".err")]));
    return { log: read(log), screen: read(screen) };
  } finally {
    rmSync(folder, { recursive: true, maxRetries: 20, retryDelay: 200 });
  }
}

describe("in a Windows console", { skip: process.platform !== "win32" && "needs Windows" }, () => {
  it("runs the steps after Ctrl-C and shows a readable report", async () => {
    const { log, screen } = await inConsole("ctrl-c", ["SIGTERM", "SIGINT"]);
    assert.equal(log, "ready\nsaved\nexit 1\n");
    assert.match(screen, /bowout: SIGINT, closing 2 steps in at most 4s\n  ✓ save .*1[\d.]*s\n  ✗ 数 ?据 ?库 .*failed after 0s: 连 ?接 ?失 ?败\nbowout: exiting after 1[\d.]*s, 1 step did not finish\n/);
  });

  for (const [event, signal] of [["ctrl-break", "SIGBREAK"], ["close", "SIGHUP"]]) it(`runs the steps after ${event} when "signals" has ${signal}`, async () => {
    const { log } = await inConsole(event, ["SIGTERM", "SIGINT", signal]);
    assert.equal(log, "ready\nsaved\nexit 1\n");
  });
});
