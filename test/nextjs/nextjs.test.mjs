// Builds a small app with the instrumentation.js from docs/recipes.md and runs the standalone server.
// Run it: npm pack --pack-destination test/nextjs && cd test/nextjs && npm install ./bowout-*.tgz && node --test
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { before, describe, it } from "node:test";

const here = import.meta.dirname;
const wait = ms => new Promise(r => setTimeout(r, ms));

/** Starts the server, sends one slow request, then SIGTERM. */
async function run({ manual, path = "/slow" }) {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await new Promise(r => probe.once("listening", r));
  const { port } = probe.address();
  await new Promise(r => probe.close(r));
  const env = { ...process.env, PORT: port, HOSTNAME: "127.0.0.1", ...manual && { NEXT_MANUAL_SIG_HANDLE: "true" } };
  const child = spawn(process.execPath, [`${here}/.next/standalone/server.js`], { env });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", d => { output += d; });
  const ended = new Promise(r => child.once("close", (code, signal) => r({ code, signal })));
  for (let tries = 0; !/Ready/.test(output); tries++) { if (tries > 300) assert.fail(`did not start: ${output}`); await wait(100); }
  const answer = fetch(`http://127.0.0.1:${port}${path}`).then(res => res.text());
  await wait(500);
  const started = performance.now();
  child.kill("SIGTERM");
  const text = await answer;
  const guard = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const end = await ended;
  clearTimeout(guard);
  console.log(`--- NEXT_MANUAL_SIG_HANDLE ${manual ? "set" : "not set"}, ${path}: ${Math.round(performance.now() - started)} ms, exit ${end.code ?? end.signal}\n${output}`);
  return { ...end, text, output };
}

describe("Next.js standalone", () => {
  before(() => {
    const recipe = /^## Next\.js\n[^]*?^```js\n([^]*?)^```/m.exec(readFileSync(`${here}/../../docs/recipes.md`, "utf8"))[1];
    writeFileSync(`${here}/instrumentation.js`, recipe);
    execFileSync(process.execPath, [`${here}/node_modules/next/dist/bin/next`, "build"], { cwd: here, stdio: "inherit", env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" } });
  });

  it("answers the open request, runs every step and exits with 0", async () => {
    const r = await run({ manual: true });
    assert.equal(r.text, "done");
    assert.match(r.output, /✓ finish requests/);
    assert.match(r.output, /✓ close database/);
    assert.equal(r.code, 0);
  });

  it("does not wait for after(), as the recipe says", async () => {
    const r = await run({ manual: true, path: "/slow?after" });
    assert.equal(r.text, "done");
    assert.doesNotMatch(r.output, /after\(\) finished/);
  });
});
