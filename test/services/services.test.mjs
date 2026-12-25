// Runs against real Postgres and Redis in Docker. `docker pause` freezes a container: its connections stay open, but nothing answers.
// Run it: npm install --prefix test/services && npm run test:services
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const services = {
  postgres: { image: "postgres:17-alpine", port: 5432, env: ["-e", "POSTGRES_HOST_AUTH_METHOD=trust"], ready: ["pg_isready", "-h", "127.0.0.1"] },
  redis: { image: "redis:8-alpine", port: 6379, env: [], ready: ["redis-cli", "ping"] },
};
let frozen;

async function run({ freeze, useBowout = true, giveUpMs = 15_000 }) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("app.mjs", import.meta.url))], {
    env: { ...process.env, BOWOUT: useBowout ? "1" : "0", PG_URL: `postgres://postgres@${services.postgres.address}/postgres`, REDIS_URL: `redis://${services.redis.address}` },
  });
  let out = "", err = "", started, guard;
  child.stderr.on("data", d => { err += d; });
  child.stdout.on("data", d => {
    out += d;
    if (started || !out.includes("ready")) return;
    if (freeze) { docker("pause", services[freeze].id); frozen = freeze; }
    started = performance.now();
    guard = setTimeout(() => child.kill("SIGKILL"), giveUpMs);
    child.kill("SIGTERM");
  });
  const [exitCode, killedBy] = await new Promise(r => child.once("close", (...end) => r(end)));
  clearTimeout(guard);
  const ms = Math.round(performance.now() - started);
  console.log(`--- ${freeze ?? "nothing"} frozen, ${useBowout ? "with" : "without"} bowout: exit code ${exitCode}, signal ${killedBy}, ${ms} ms\n${err}`);
  return { exitCode, killedBy, out, err, ms };
}

describe("with real Postgres and Redis", () => {
  before(async () => {
    for (const s of Object.values(services)) {
      s.id = docker("run", "-d", "-p", `127.0.0.1::${s.port}`, ...s.env, s.image);
      s.address = docker("port", s.id, String(s.port)).split("\n")[0];
    }
    for (const s of Object.values(services)) {
      for (let tries = 0; ; tries++) {
        try { docker("exec", s.id, ...s.ready); break; } catch (error) { if (tries > 60) throw error; }
        await new Promise(r => setTimeout(r, 500));
      }
    }
  });
  afterEach(() => { if (frozen) docker("unpause", services[frozen].id); frozen = undefined; });
  after(() => { for (const s of Object.values(services)) if (s.id) docker("rm", "-f", s.id); });

  it("closes everything when both answer", async () => {
    const r = await run({});
    assert.equal(r.exitCode, 0, r.err);
    assert.equal(r.err.match(/✓/g).length, 5);
  });

  for (const [name, step, other] of [["postgres", "save usage", "close Redis"], ["redis", "close Redis", "close Postgres"]]) {
    it(`hangs without bowout when ${name} is frozen`, async () => {
      const r = await run({ freeze: name, useBowout: false });
      assert.equal(r.killedBy, "SIGKILL");
      assert.doesNotMatch(r.out, /logs sent/);
    });

    it(`leaves on time with bowout when ${name} is frozen, and names it`, async () => {
      const r = await run({ freeze: name });
      assert.equal(r.exitCode, 1, r.err);
      assert.ok(r.ms < 6000, `${r.ms}`);
      assert.match(r.err, new RegExp(`✗ ${step} +stuck, gave up after [\\d.]+s\\n    still connected to .*${services[name].address.replaceAll(".", "\\.")}`));
      assert.match(r.err, new RegExp(`✓ ${other} `));
      assert.match(r.out, /logs sent/);
    });
  }
});
