// A small service whose database accepts the connection but never answers again.
// Run it: node examples/frozen-database.mjs
import http from "node:http";
import net from "node:net";
import { Worker } from "node:worker_threads";
import { bowout } from "../src/index.mjs";

// The stand-in for a frozen database, in its own thread.
const frozen = new Worker(`
  const { parentPort } = require("node:worker_threads");
  const server = require("node:net").createServer(() => {});
  server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
`, { eval: true });
const db = net.connect(await new Promise(resolve => frozen.once("message", resolve)), "127.0.0.1");
await new Promise(resolve => db.once("connect", resolve));

const server = http.createServer((_, res) => res.end("ok"));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const job = new Promise(resolve => setTimeout(resolve, 1200));

bowout()
  .step("stop taking requests", () => server.close())
  .step("finish running jobs", () => job)
  .step("save to the database", () => new Promise(resolve => {
    db.write("usage: 42 requests");
    db.once("data", resolve); // The answer never comes.
  }));

process.kill(process.pid, "SIGTERM");
