import { writeSync } from "node:fs";
import { Server } from "node:net";
import { constants } from "node:os";
import { inspect } from "node:util";

const UNITS = { ms: 1, s: 1000, m: 60_000 };
/** How long an HTTP connection that has not sent anything yet may still send its first request. */
const SILENT_MS = 500;
const CHECK_MS = 50;
let active = false;

/** Turns 1500, "1500ms", "1.5s" or "1m" into milliseconds. */
function parseLimit(value) {
  const [, amount, unit] = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(typeof value === "number" ? `${value}ms` : value) ?? [];
  const ms = Number(amount) * UNITS[unit];
  if (!(ms > 0)) throw new TypeError(`bowout: "${value}" is not a time limit. Use milliseconds, or text such as "500ms", "20s" or "1m".`);
  return ms;
}

export function bowout({ limit = "8s", signals = ["SIGTERM", "SIGINT"], uncaught = false, log = printLine } = {}) {
  const totalMs = parseLimit(limit);
  if (active) throw new Error("bowout: already set up in this process. Add your steps to the first one.");
  active = true;

  const steps = [];
  let closing, errors = 0;

  const say = (line, entry) => {
    // A broken logger must not keep the process alive.
    try { if (log) log(line, entry); } catch {}
  };

  // An uncaught error must not cut the shutdown short: a dying connection often throws one, and later steps still have work to do.
  const onError = error => {
    errors++;
    // Printed even when `log` is false: the reason for a crash must not get lost.
    try { (log || printLine)(`bowout: uncaught error: ${inspect(error)}`, { type: "error", error }); } catch {}
    closing ??= close("uncaught error", 1);
  };

  async function close(reason, code) {
    if (!uncaught) process.on("uncaughtException", onError);
    const started = performance.now();
    const left = () => Math.max(0, totalMs - (performance.now() - started));
    const width = Math.max(0, ...steps.map(s => s.name.length));
    say(`bowout: ${reason}, closing ${count(steps.length, "step")} in at most ${seconds(totalMs)}`, { type: "start", reason, limitMs: totalMs });
    await null; // So that `closing` is set before the first step runs.

    setInterval(drainAll, CHECK_MS);
    let unfinished = 0;
    for (const [i, step] of steps.entries()) {
      // A stuck step only gets its share of the time left, so every later step still has a turn.
      const share = left() / (steps.length - i);
      const entry = await run(step, Math.min(step.limitMs ?? share, left()));
      if (entry.status !== "done") unfinished++;
      say(describe(entry, width), entry);
    }

    const ms = Math.round(performance.now() - started);
    const exitCode = code || (unfinished || errors ? 1 : 0);
    say(`bowout: exiting after ${seconds(ms)}${unfinished ? `, ${count(unfinished, "step")} did not finish` : ""}`, { type: "end", ms, unfinished, exitCode });
    process.exit(exitCode);
  }

  const app = {
    step(name, close, options = {}) {
      if (typeof name !== "string" || typeof close !== "function") throw new TypeError('bowout: use .step("name", () => close())');
      if (closing) throw new Error(`bowout: cannot add "${name}", the process is already closing.`);
      steps.push({ name, close, limitMs: options.limit === undefined ? undefined : parseLimit(options.limit) });
      return app;
    },
    exit(code = 0, reason = "exit requested") {
      return closing ??= close(reason, code);
    },
  };

  if (uncaught) process.on("uncaughtException", onError);
  for (const signal of signals) {
    process.on(signal, () => {
      if (closing) {
        say(`bowout: ${signal} again, exiting now`, { type: "forced", signal });
        process.exit(128 + (constants.signals[signal] ?? 0));
      }
      closing = close(signal, 0);
    });
  }
  return app;
}

async function run(step, limitMs) {
  const started = performance.now();
  const stop = new AbortController();
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(resolve, limitMs, "stuck"); });
  const work = (async () => {
    await closed(await step.close({ signal: stop.signal }));
    return "done";
  })();
  const entry = { type: "step", step: step.name, limitMs: Math.round(limitMs) };
  try {
    entry.status = await Promise.race([work, late]);
  } catch (error) {
    entry.status = "failed";
    entry.error = error;
  }
  clearTimeout(timer);
  entry.ms = Math.round(performance.now() - started);
  if (entry.status === "stuck") {
    Object.assign(entry, openConnections());
    work.catch(() => {}); // It may still fail later, when nobody is waiting for it.
    stop.abort(new Error(`bowout: "${step.name}" ran out of time`));
  }
  return entry;
}

/** server.close() returns the server, not a promise, so wait for the server itself. */
function closed(server) {
  if (!(server instanceof Server)) return;
  return new Promise(resolve => {
    const check = () => {
      if (server.listening) return;
      drain(server);
      server.getConnections((_, open) => {
        if (open) return;
        clearInterval(timer);
        resolve();
      });
    };
    const timer = setInterval(check, CHECK_MS);
    check();
  });
}

const draining = new Map();

/** Ends the connections of a closing HTTP server that no request is using. Node.js does this only once, when close() is called. */
function drain(server) {
  if (server.listening || !server.closeIdleConnections) return;
  if (!draining.has(server)) {
    draining.set(server, performance.now());
    // A client that sends one request after another never leaves an idle moment, so ask it to stop using this connection.
    server.prependListener("request", (req, res) => {
      if (req.httpVersionMajor === 1 && !res.headersSent) res.setHeader("Connection", "close");
    });
  }
  server.closeIdleConnections();
  // Browsers and proxies also open connections in advance. Node.js does not count one as idle before its first request.
  if (performance.now() - draining.get(server) < SILENT_MS) return;
  for (const s of openSockets()) if (s.server === server && s.bytesRead === 0) s.destroy();
}

/** Finds closing servers that no step returned, such as the one inside a framework's own close(). */
function drainAll() {
  for (const server of new Set(openSockets().map(s => s.server))) if (server) drain(server);
}

const openSockets = () => (process._getActiveHandles?.() ?? []).filter(h => h.remoteAddress && h.remotePort && !h.destroyed);

/** What still holds the process open: addresses it is connected to, and how many clients are connected to it. */
function openConnections() {
  const sockets = openSockets();
  const outgoing = sockets.filter(s => !s.server).map(s => `${s.remoteFamily === "IPv6" ? `[${s.remoteAddress}]` : s.remoteAddress}:${s.remotePort}`);
  return { connections: [...new Set(outgoing)], clients: sockets.length - outgoing.length };
}

function describe({ step, status, ms, error, connections, clients }, width) {
  const name = step.padEnd(width);
  if (status === "done") return `  ✓ ${name}  ${seconds(ms)}`;
  if (status === "failed") return `  ✗ ${name}  failed after ${seconds(ms)}: ${error?.message ?? error}`;
  const lines = [`  ✗ ${name}  stuck, gave up after ${seconds(ms)}`];
  if (connections.length) lines.push(`    still connected to ${connections.join(", ")}`);
  if (clients) lines.push(`    ${count(clients, "client")} still connected`);
  return lines.join("\n");
}

const seconds = ms => `${(ms / 1000).toFixed(1).replace(/\.0$/, "")}s`;
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function printLine(line) {
  // Written directly, because process.exit() can drop output that is still queued.
  writeSync(2, `${line}\n`);
}
