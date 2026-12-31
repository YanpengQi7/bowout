// Runs the code blocks of docs/recipes.md as they are. Redis comes from Docker.
// Run it: npm install --prefix test/recipes && npm run test:recipes
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = new URL("./", import.meta.url);
const folder = new URL("tmp/", here); // Inside this folder, so that imports find node_modules.
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const wait = ms => new Promise(r => setTimeout(r, ms));

const recipes = Object.fromEntries(readFileSync(new URL("../../docs/recipes.md", here), "utf8").split(/^## /m).slice(1)
  .map(section => [section.split("\n", 1)[0], /^```js\n([^]*?)^```/m.exec(section)?.[1]]));

async function freePort() {
  const server = net.createServer().listen(0);
  await new Promise(r => server.once("listening", r));
  const { port } = server.address();
  await new Promise(r => server.close(r));
  return port;
}

/** Starts a recipe. `extra` is code that runs after it. */
async function start(name, { env = {}, extra = "" } = {}) {
  assert.ok(recipes[name], `no code for "${name}" in docs/recipes.md`);
  const file = new URL(`${name.replace(/\W/g, "-")}.mjs`, folder);
  writeFileSync(file, `${recipes[name]}\n${extra}`);
  const port = await freePort();
  const child = spawn(process.execPath, [fileURLToPath(file)], { env: { ...process.env, PORT: port, ...env } });
  const app = { child, port, out: "", err: "" };
  child.stdout.on("data", d => { app.out += d; });
  child.stderr.on("data", d => { app.err += d; });
  app.ended = new Promise(r => child.once("close", (code, signal) => r({ code, signal })));
  return app;
}

async function until(check, app, what) {
  for (let i = 0; i < 100; i++) { if (await check()) return; await wait(100); }
  app.child.kill("SIGKILL");
  assert.fail(`${what} did not happen. stderr: ${app.err}`);
}

const listening = app => until(() => new Promise(r => {
  const probe = net.connect(app.port, "127.0.0.1", () => { probe.destroy(); r(true); }).on("error", () => r(false));
}), app, "listening");

async function finish(app) {
  const guard = setTimeout(() => app.child.kill("SIGKILL"), 30_000);
  const end = await app.ended;
  clearTimeout(guard);
  console.log(app.err);
  return end;
}

describe("recipes", () => {
  let redis, redisPort;
  before(async () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(new URL("app.module.js", folder), `
      import "reflect-metadata";
      import { Controller, Get, Module } from "@nestjs/common";
      class Slow { async get() { await new Promise(r => setTimeout(r, 1000)); return "done"; } }
      Get()(Slow.prototype, "get", Object.getOwnPropertyDescriptor(Slow.prototype, "get"));
      Controller()(Slow);
      export class AppModule { onModuleDestroy() { console.log("hook ran"); } }
      Module({ controllers: [Slow] })(AppModule);`);
    redis = docker("run", "-d", "-p", "127.0.0.1::6379", "redis:8-alpine");
    redisPort = docker("port", redis, "6379").split("\n")[0].split(":").pop();
    for (let tries = 0; ; tries++) {
      try { docker("exec", redis, "redis-cli", "ping"); break; } catch (error) { if (tries > 60) throw error; }
      await wait(500);
    }
  });
  after(() => { if (redis) docker("rm", "-f", redis); });

  for (const name of ["Express", "Fastify", "NestJS", "WebSockets", "Kubernetes"]) {
    it(`${name}: answers the open request, then exits with 0`, async () => {
      const app = await start(name);
      await listening(app);
      const answer = fetch(`http://127.0.0.1:${app.port}/`).then(res => res.text());
      if (name === "WebSockets") {
        const { WebSocket } = await import("ws");
        const client = new WebSocket(`ws://127.0.0.1:${app.port}`);
        app.closed = new Promise(r => client.once("close", r));
        await new Promise(r => client.once("open", r));
      }
      await wait(300);
      app.child.kill("SIGTERM");
      if (name === "Kubernetes") {
        await wait(2000); // Traffic that arrives after the signal.
        assert.equal(await (await fetch(`http://127.0.0.1:${app.port}/`)).text(), "done");
      }
      assert.equal(await answer, "done");
      if (app.closed) assert.equal(await app.closed, 1001);
      const end = await finish(app);
      assert.equal(end.code, 0, app.err);
      assert.doesNotMatch(app.err, /✗/);
      if (name === "NestJS") assert.match(app.out, /hook ran/);
      // Without dropping idle connections, the server stays open for several more seconds.
      if (name !== "Kubernetes") assert.ok(Number(/exiting after ([\d.]+)s/.exec(app.err)[1]) < 3, app.err);
    });
  }

  it("Fastify: answers a request that arrives on an open connection just after the signal", async () => {
    const app = await start("Fastify");
    await listening(app);
    const agent = new http.Agent({ keepAlive: true });
    const get = () => new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: app.port, agent }, res => resolve(res.resume().statusCode)).on("error", reject));
    assert.equal(await get(), 200);
    app.child.kill("SIGTERM");
    await new Promise(r => app.child.stderr.once("data", r)); // It is closing now.
    assert.equal(await get(), 200);
    assert.equal((await finish(app)).code, 0, app.err);
  });

  for (const signal of ["SIGTERM", "SIGINT"]) {
    it(`Cluster: ${signal === "SIGTERM" ? "SIGTERM to the primary" : "Ctrl-C, which reaches all processes,"} lets the workers answer`, async () => {
      const app = await start("Cluster", { extra: 'if (cluster.isPrimary) for (const w of Object.values(cluster.workers)) console.log(`worker=${w.process.pid}`);' });
      await listening(app);
      const workers = [...app.out.matchAll(/worker=(\d+)/g)].map(m => Number(m[1]));
      assert.equal(workers.length, 2);
      await wait(500); // Both workers are listening.
      const answers = Promise.all([1, 2].map(() => fetch(`http://127.0.0.1:${app.port}/`).then(res => res.text())));
      await wait(300);
      app.child.kill(signal);
      if (signal === "SIGINT") for (const pid of workers) process.kill(pid, signal);
      assert.deepEqual(await answers, ["done", "done"]);
      assert.equal((await finish(app)).code, 0, app.err);
      assert.equal(app.err.match(/✓ finish requests/g)?.length, 2, app.err);
      assert.match(app.err, /✓ stop workers/);
    });
  }

  it("Event streams: answers the open request and ends the stream, then exits with 0", async () => {
    const app = await start("Event streams");
    await listening(app);
    const stream = await fetch(`http://127.0.0.1:${app.port}/events`);
    const events = stream.text(); // Rejects if the connection is cut off instead.
    const answer = fetch(`http://127.0.0.1:${app.port}/`).then(res => res.text());
    await wait(300);
    app.child.kill("SIGTERM");
    assert.equal(await events, "data: hello\n\n");
    assert.equal(await answer, "done");
    assert.equal((await finish(app)).code, 0, app.err);
    assert.ok(Number(/exiting after ([\d.]+)s/.exec(app.err)[1]) < 3, app.err);
  });

  it("HTTP/2: answers the open request, then exits with 0 although the client stays connected", async () => {
    const app = await start("HTTP/2");
    await listening(app);
    const client = http2.connect(`http://127.0.0.1:${app.port}`).on("error", () => {});
    const answer = new Promise((resolve, reject) => {
      let text = "";
      client.request({ ":path": "/" }).setEncoding("utf8").on("data", d => { text += d; }).on("end", () => resolve(text)).on("error", reject);
    });
    await wait(300);
    app.child.kill("SIGTERM");
    assert.equal(await answer, "done");
    assert.equal((await finish(app)).code, 0, app.err);
    assert.ok(Number(/exiting after ([\d.]+)s/.exec(app.err)[1]) < 3, app.err);
    client.destroy();
  });

  it("Uncaught errors: answers the open request, then exits with 1", async () => {
    const app = await start("Uncaught errors", { extra: 'process.once("SIGUSR2", () => { throw new Error("bug"); });' });
    await listening(app);
    const answer = fetch(`http://127.0.0.1:${app.port}/`).then(res => res.text());
    await wait(300);
    app.child.kill("SIGUSR2");
    assert.equal(await answer, "done");
    assert.equal((await finish(app)).code, 1);
    assert.match(app.err, /uncaught error: Error: bug/);
  });

  for (const freeze of [false, true]) {
    it(`BullMQ worker: ${freeze ? "leaves on time when Redis is frozen" : "finishes the running job"}`, async () => {
      const extra = `
        import { Queue } from "bullmq";
        worker.on("active", () => console.log("active"));
        worker.on("completed", () => console.log("completed"));
        const queue = new Queue("mail", { connection });
        await queue.add("hello", {});`;
      const app = await start("BullMQ worker", { env: { REDIS_PORT: redisPort }, extra });
      await until(() => app.out.includes("active"), app, "the job");
      if (freeze) docker("pause", redis);
      try {
        app.child.kill("SIGTERM");
        const end = await finish(app);
        assert.match(app.out, /logs sent/);
        assert.equal(end.code, freeze ? 1 : 0, app.err);
        if (freeze) assert.match(app.err, new RegExp(`✗ finish running jobs  stuck, gave up after 7\\.[2-9]s\\n    still connected to 127\\.0\\.0\\.1:${redisPort}`));
        else assert.match(app.out, /completed/);
      } finally {
        if (freeze) docker("unpause", redis);
      }
    });
  }

  it("the types work in ES modules and in CommonJS", () => {
    const code = `import { bowout, type Entry } from "bowout";
      const app = bowout({ limit: "25s", uncaught: true, signals: ["SIGTERM"], log: (line: string, entry: Entry) => { if (entry.type === "error") console.log(entry.error); } })
        .step("one", async ({ signal }) => { signal.throwIfAborted(); }, { limit: 500 });
      // @ts-expect-error: not a time limit
      app.step("two", () => {}, { limit: "2 minutes" });
      export const never: Promise<never> = app.exit(1, "bad config");`;
    for (const name of ["types.mts", "types.cts"]) writeFileSync(new URL(name, folder), code);
    const tsc = fileURLToPath(new URL("node_modules/typescript/bin/tsc", here));
    const run = (...args) => { try { execFileSync(process.execPath, [tsc, "--noEmit", "--strict", ...args], { cwd: fileURLToPath(folder), encoding: "utf8" }); } catch (e) { assert.fail(e.stdout || e.message); } };
    // Without --types node, which TypeScript 6 and newer no longer add by themselves.
    run("--module", "nodenext", "types.mts", "types.cts");
    run("--module", "node16", "types.mts", "types.cts"); // Here require() of an ES module is an error, so CommonJS needs its own declaration.
    run("--module", "esnext", "--moduleResolution", "bundler", "types.mts");
  });
});
