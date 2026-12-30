// The same small service, closed by each package in turn: node service.mjs <package>
// Three things to do: close the server, save something to the database, send the logs. Every package gets 6 seconds.
import http from "node:http";
import net from "node:net";
import { setTimeout as wait } from "node:timers/promises";

const LIMIT = 6000;
const { SAVE, PG_URL, DB_PORT } = process.env;

const server = http.createServer(async (req, res) => {
  const { searchParams } = new URL(req.url, "http://localhost");
  await wait(Number(searchParams.get("wait")));
  res.end(Buffer.alloc(Number(searchParams.get("bytes")) || 4, "a"));
});
server.on("upgrade", (_, socket) => {
  socket.on("error", () => {}).write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
});

let save = async () => {};
if (SAVE === "error") {
  // Something in the background fails while this step runs, and nothing catches it.
  save = async () => { Promise.reject(new Error("connection lost")); await wait(200); };
} else if (SAVE === "frozen" && PG_URL) {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: PG_URL });
  pool.on("error", () => {});
  await pool.query("SELECT 1");
  save = () => pool.query("SELECT 1");
} else if (SAVE === "frozen") {
  const db = net.connect(DB_PORT, "127.0.0.1");
  await new Promise(resolve => db.once("connect", resolve));
  save = () => new Promise(resolve => { db.write("usage"); db.once("data", resolve); });
}
const closeServer = () => new Promise(resolve => server.close(resolve));
const sendLogs = async () => { console.log("logs sent"); };

const packages = {
  async "server.close()"() {
    process.once("SIGTERM", async () => { await closeServer(); await save(); await sendLogs(); process.exit(0); });
  },
  async bowout() {
    const { bowout } = await import("../src/index.mjs");
    bowout({ limit: LIMIT })
      .step("close server", () => server.close())
      .step("save usage", save)
      .step("send logs", sendLogs);
  },
  async "close-with-grace"() {
    const { default: closeWithGrace } = await import("close-with-grace");
    closeWithGrace({ delay: LIMIT }, async ({ err }) => { if (err) console.error(err); await closeServer(); await save(); await sendLogs(); });
  },
  async stoppable() {
    const { default: stoppable } = await import("stoppable");
    stoppable(server, LIMIT);
    process.once("SIGTERM", () => server.stop(async () => { await save(); await sendLogs(); process.exit(0); }));
  },
  async terminus() {
    const { createTerminus } = await import("@godaddy/terminus").then(m => m.default ?? m);
    createTerminus(server, { signals: ["SIGTERM"], timeout: LIMIT, onSignal: async () => { await save(); await sendLogs(); }, logger: console.error });
  },
};
await packages[process.argv[2]]();
server.listen(0, "127.0.0.1", () => console.log(`port=${server.address().port}`));
