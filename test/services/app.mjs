// A small service that uses Postgres and Redis. BOWOUT=0 closes the same things with plain awaits.
import http from "node:http";
import Redis from "ioredis";
import pg from "pg";
import { bowout } from "../../src/index.mjs";

const pool = new pg.Pool({ connectionString: process.env.PG_URL });
const redis = new Redis(process.env.REDIS_URL);
pool.on("error", () => {});
redis.on("error", () => {});
await pool.query("CREATE TABLE IF NOT EXISTS usage (requests int)");
await redis.ping();

const server = http.createServer((_, res) => res.end("ok"));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

const steps = [
  ["stop taking requests", () => server.close()],
  ["save usage", () => pool.query("INSERT INTO usage VALUES (1)")],
  ["close Postgres", () => pool.end()],
  ["close Redis", () => redis.quit()],
  ["send logs", () => console.log("logs sent")],
];

if (process.env.BOWOUT === "0") {
  process.on("SIGTERM", async () => {
    for (const [, close] of steps) await close();
    process.exit(0);
  });
} else {
  const app = bowout({ limit: "4s" });
  for (const [name, close] of steps) app.step(name, close);
}
console.log("ready");
