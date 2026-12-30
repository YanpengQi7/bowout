// Runs the same service with each package and writes what happened as a table.
// npm install --prefix compare && node compare/compare.mjs          prints the table
// node compare/compare.mjs --write | --check                        updates docs/comparison.md, or fails when it is out of date
// With Docker the frozen database is a real Postgres. Without it, a server that never answers.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";

const PACKAGES = ["bowout", "close-with-grace", "stoppable", "terminus", "server.close()"];
const GIVE_UP_MS = 15_000;
const service = fileURLToPath(new URL("service.mjs", import.meta.url));
const page = new URL("../docs/comparison.md", import.meta.url);
const wait = ms => new Promise(r => setTimeout(r, ms));
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** Sends one request. The result is "answered" only when the whole answer arrived. */
function request(port, { path = "/", agent, slow = 0 } = {}) {
  return new Promise(resolve => {
    http.get({ port, host: "127.0.0.1", path, agent }, res => {
      let bytes = 0;
      res.on("data", d => { bytes += d.length; }).on("end", () => resolve("answered")).on("error", () => resolve(`cut off after ${bytes} bytes`));
      if (slow) { res.pause(); setTimeout(() => res.resume(), slow); }
    }).on("error", error => resolve(error.code === "ECONNREFUSED" ? "refused" : "cut off"));
  });
}
const keepAlive = () => new http.Agent({ keepAlive: true, maxSockets: 1 });
const MANY = 64 * 1024 * 1024;

async function connect(port, text) {
  const socket = net.connect(port, "127.0.0.1").on("error", () => {});
  await new Promise(r => socket.once("connect", r));
  if (text) { socket.write(text); await new Promise(r => socket.once("data", r)); }
  socket.resume();
  return socket;
}

// Each case prepares its client before the signal and returns how to find out what the client saw.
const answer = options => async port => {
  const result = request(port, { agent: keepAlive(), ...options });
  await wait(300);
  return async () => (await result) === "answered" ? "answered" : "**answer cut off**";
};
const logs = run => run.out.includes("logs sent") ? "logs sent" : "**logs not sent**";
const CASES = [
  { name: "A request takes 1 second", client: answer({ path: "/?wait=1000" }) },
  { name: "A request takes 3 seconds", client: answer({ path: "/?wait=3000" }) },
  { name: "A request takes 5.5 seconds", client: answer({ path: "/?wait=5500" }) },
  { name: "A large answer to a slow client, started before the signal", client: answer({ path: `/?bytes=${MANY}`, slow: 1000 }) },
  { name: "A large answer to a slow client, started after the signal", client: answer({ path: `/?wait=500&bytes=${MANY}`, slow: 1000 }) },
  { name: "20 clients send one request after another", async client(port) {
    const lost = [];
    let on = true;
    const clients = Array.from({ length: 20 }, async () => {
      const agent = keepAlive();
      while (on) {
        const result = await request(port, { path: "/?wait=20", agent });
        if (result === "refused") break;
        if (result !== "answered") { lost.push(result); break; }
      }
      agent.destroy();
    });
    await wait(500);
    return async () => { on = false; await Promise.all(clients); return lost.length ? "**some requests cut off**" : "all answered"; };
  } },
  { name: "A connection was opened in advance and never used", async client(port) { await connect(port); await wait(100); return () => ""; } },
  { name: "A WebSocket is open", async client(port) {
    await connect(port, "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    return () => "";
  } },
  { name: "The database is frozen", save: "frozen", judge: run => `${logs(run)}, ${run.err.includes("save usage") ? "says what is stuck" : "does not say what is stuck"}` },
  { name: "Something throws during the shutdown", save: "error", judge: logs },
];

async function run(name, { client = async () => () => "", save = "", judge }, database) {
  const child = spawn(process.execPath, [service, name], { env: { ...process.env, SAVE: save, ...database.env } });
  const result = { out: "", err: "" };
  child.stdout.on("data", d => { result.out += d; });
  child.stderr.on("data", d => { result.err += d; });
  const ended = new Promise(r => child.once("close", (code, signal) => r({ code, signal })));
  while (!/port=\d+/.test(result.out)) {
    await wait(20);
    if (child.exitCode !== null) throw new Error(`${name} did not start: ${result.err}`);
  }
  const seen = await client(Number(/port=(\d+)/.exec(result.out)[1]));
  return { result, async finish() {
    const started = performance.now();
    child.kill("SIGTERM");
    let killed = false;
    const guard = setTimeout(() => { killed = true; child.kill("SIGKILL"); }, GIVE_UP_MS);
    const { code, signal } = await ended;
    clearTimeout(guard);
    const ms = performance.now() - started;
    const parts = [await seen(), judge?.(result), killed ? `**still running after ${GIVE_UP_MS / 1000}s**` : ms < 500 ? "leaves at once" : `leaves after ${Math.round(ms / 1000)}s`];
    console.error(`  ${name}: ${Math.round(ms)} ms, exit ${code ?? signal}${result.err ? `\n${result.err.trimEnd().replace(/^/gm, "    ")}` : ""}`);
    return parts.filter(Boolean).join(", ");
  } };
}

async function startDatabase() {
  try { docker("version"); } catch {
    const server = net.createServer(socket => socket.on("error", () => {})).listen(0, "127.0.0.1");
    await new Promise(r => server.once("listening", r));
    console.error("No Docker: using a server that never answers instead of Postgres.");
    return { env: { DB_PORT: server.address().port }, stop: () => server.close() };
  }
  const id = docker("run", "-d", "-p", "127.0.0.1::5432", "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "postgres:17-alpine");
  for (let tries = 0; ; tries++) {
    try { docker("exec", id, "pg_isready", "-h", "127.0.0.1"); break; } catch (error) { if (tries > 60) throw error; }
    await wait(500);
  }
  const address = docker("port", id, "5432").split("\n")[0];
  return { env: { PG_URL: `postgres://postgres@${address}/postgres` }, freeze: () => docker("pause", id), stop: () => docker("rm", "-f", id) };
}

const database = await startDatabase();
const rows = [];
for (const test of CASES) {
  console.error(test.name);
  // One after another where the machine matters, side by side where they only wait.
  const cells = [];
  if (test.save) {
    const runs = [];
    for (const name of PACKAGES) runs.push(await run(name, test, database));
    if (test.save === "frozen") database.freeze?.();
    cells.push(...await Promise.all(runs.map(r => r.finish())));
  } else {
    for (const name of PACKAGES) cells.push(await (await run(name, test, database)).finish());
  }
  rows.push([test.name, ...cells]);
}
database.stop();

const table = [["", ...PACKAGES.map(p => p.includes("(") ? `\`${p}\` alone` : p)], PACKAGES.concat("").map(() => "---"), ...rows].map(r => `| ${r.join(" | ")} |`).join("\n");
console.log(table);
const [start, end] = ["<!-- table: written by compare/compare.mjs -->\n", "\n<!-- end of table -->"];
const cut = text => { const [before, rest] = text.split(start); return [before, ...rest.split(end)]; };
if (process.argv.includes("--write")) {
  const [before, , after] = cut(readFileSync(page, "utf8"));
  writeFileSync(page, before + start + table + end + after);
}
/** The same results, with at most one second of difference. */
function matches(a, b) {
  const seconds = text => [...text.replaceAll("at once", "after 0s").matchAll(/after (\d+)s/g)].map(m => Number(m[1]));
  const words = text => text.replace(/leaves (at once|after \d+s)/g, "leaves");
  const [x, y] = [seconds(a), seconds(b)];
  return words(a) === words(b) && x.length === y.length && x.every((s, i) => Math.abs(s - y[i]) <= 1);
}
if (process.argv.includes("--check") && !matches(cut(readFileSync(page, "utf8"))[1], table)) {
  console.error("docs/comparison.md does not match this run.");
  process.exitCode = 1;
}
process.exit();
