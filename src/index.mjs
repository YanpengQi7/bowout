import { subscribe } from "node:diagnostics_channel";
import { writeSync } from "node:fs";
import { Server, Socket } from "node:net";
import { constants } from "node:os";
import { isatty } from "node:tty";
import { inspect } from "node:util";

const UNITS = { ms: 1, s: 1000, m: 60_000 };
/** How long an unused connection may still send a request that is already on its way. */
const REUSE_MS = 100, FIRST_REQUEST_MS = 500;
/** How many uncaught errors are printed. A log that fails for every line would otherwise go on forever. */
const MAX_ERRORS = 100;
/** A longer timer would fire at once. */
const MAX_LIMIT_MS = 2 ** 31 - 1;
/** The same signal again within this time is the same one, passed on by a parent such as nodemon or `node --watch`. */
const SAME_SIGNAL_MS = 100;
/** Signals that only some systems have, such as Ctrl-Break on Windows. One list has to work on all of them. */
const ELSEWHERE = ["SIGBREAK", "SIGINFO", "SIGLOST", "SIGPOLL", "SIGPWR", "SIGSTKFLT", "SIGUNUSED"];
let active = false;

/** Turns 1500, "1500ms", "1.5s" or "1m" into milliseconds. */
function parseLimit(value) {
  const [, amount, unit] = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(typeof value === "number" ? `${value}ms` : value) ?? [];
  const ms = Number(amount) * UNITS[unit];
  if (!(ms > 0 && ms <= MAX_LIMIT_MS)) throw new TypeError(`bowout: "${value}" is not a time limit. Use milliseconds, or text such as "500ms", "20s" or "1m", up to 24 days.`);
  return ms;
}

// Without these checks a mistake shows only at the shutdown: no report, the wrong limit, or no shutdown at all.
function checkObject(options, example) {
  if (options === null || typeof options !== "object") throw new TypeError(`bowout: ${text(options)} is not an options object. Use ${example}.`);
}
function checkSignals(signals) {
  if (!Array.isArray(signals)) throw new TypeError(`bowout: "signals" must be a list, such as ["SIGTERM", "SIGINT"], not ${text(signals)}.`);
  for (const signal of signals) {
    if (signal === "SIGKILL" || signal === "SIGSTOP") throw new TypeError(`bowout: no process can handle ${signal}. Use SIGTERM.`);
    // Windows does not know all signals, and a service may name one that it only gets elsewhere.
    if (!(signal in constants.signals) && !ELSEWHERE.includes(signal) && process.platform !== "win32") throw new TypeError(`bowout: ${text(signal)} is not a signal. Use names such as "SIGTERM".`);
  }
}

export function bowout(options = {}) {
  checkObject(options, '{ limit: "8s" }');
  const { limit = "8s", signals = ["SIGTERM", "SIGINT"], uncaught = false, log = printLine } = options;
  const totalMs = parseLimit(limit);
  checkSignals(signals);
  if (log && typeof log !== "function") throw new TypeError('bowout: "log" must be a function, such as (line, entry) => logger.info(entry, line), or false.');
  if (active) throw new Error("bowout: already set up in this process. Add your steps to the first one.");
  active = true;

  const steps = [];
  let closing, errors = 0, last = {};

  // A broken logger must not keep the process alive. It may throw, or return a promise that rejects.
  const send = (to, line, entry) => {
    try { Promise.resolve(to(line, entry)).catch(() => {}); } catch {}
  };
  const say = (line, entry) => { if (log) send(log, line, entry); };
  const report = (what, error) => {
    if (++errors > MAX_ERRORS) return;
    const more = errors === MAX_ERRORS ? "\nbowout: more errors are not shown" : "";
    // Printed even when `log` is false: the reason for a crash must not get lost.
    send(log || printLine, `bowout: ${what}: ${text(error)}${more}`, { type: "error", error });
  };

  // An uncaught error must not cut the shutdown short: a dying connection often throws one, and later steps still have work to do.
  const onError = error => {
    report("uncaught error", error);
    closing ??= close("uncaught error", 1);
  };

  // process.exit() throws when an "exit" listener does, and the process would then stay. The second call skips the listeners.
  const leave = code => {
    try { process.exit(code); } catch (error) {
      report('error in an "exit" listener', error);
      process.exit(code || 1);
    }
  };

  async function close(reason, code) {
    if (!uncaught) process.on("uncaughtException", onError);
    const started = performance.now();
    const left = () => Math.max(0, totalMs - (performance.now() - started));
    const width = Math.max(0, ...steps.map(s => s.name.length));
    say(`bowout: ${reason}, closing ${count(steps.length, "step")} in at most ${seconds(totalMs)}`, { type: "start", reason, limitMs: totalMs });
    await null; // So that `closing` is set before the first step runs.

    releaseConnections();
    let unfinished = 0;
    const closedBy = new Map();
    for (const [i, step] of steps.entries()) {
      // A step may use the time that is left, except a tenth of the total for each step after it. So a slow request has time
      // to finish, and a stuck step cannot take the turn of the later ones. With more than ten steps, each gets an equal share.
      const later = steps.length - i - 1;
      const reserve = Math.min(totalMs / 10, left() / (later + 1));
      // In a cluster worker, the server itself is not among the handles, but its clients are.
      const listening = new Set(handles().map(h => h.server ?? h).filter(h => h instanceof Server && h.listening));
      const entry = await run(step, Math.min(step.limitMs ?? left() - later * reserve, left()));
      if (entry.status !== "done") unfinished++;
      else for (const server of listening) if (!server.listening) closedBy.set(server, step.name);
      say(describe(entry, width), entry);
    }
    // Later steps may have given these requests the time they needed, so look only now.
    for (const [server, step] of closedBy) {
      const requests = unanswered(server);
      if (requests) say(`bowout: ${count(requests, "request")} did not get a complete answer, because the step "${step}" did not wait for its server. Return server.close() from the step.`, { type: "unanswered", step, requests });
    }

    const ms = Math.round(performance.now() - started);
    const exitCode = code || (unfinished || errors ? 1 : 0);
    say(`bowout: exiting after ${seconds(ms)}${unfinished ? `, ${count(unfinished, "step")} did not finish` : ""}`, { type: "end", ms, unfinished, exitCode });
    leave(exitCode);
  }

  const app = {
    step(name, close, options = {}) {
      if (typeof name !== "string" || typeof close !== "function") throw new TypeError('bowout: use .step("name", () => close())');
      checkObject(options, '.step("name", close, { limit: "2s" })');
      if (closing) throw new Error(`bowout: cannot add "${name}", the process is already closing.`);
      steps.push({ name, close, limitMs: options.limit === undefined ? undefined : parseLimit(options.limit) });
      return app;
    },
    exit(code = 0, reason = "exit requested") {
      const failed = code instanceof Error; // As in main().catch(app.exit)
      if (!failed && !Number.isInteger(Number(code))) throw new TypeError(`bowout: ${text(code)} is not an exit code. Use a whole number or an Error.`);
      if (failed) report("error", code);
      return closing ??= close(reason, failed ? 1 : Number(code));
    },
  };

  if (uncaught) process.on("uncaughtException", onError);
  for (const signal of signals) {
    process.on(signal, () => {
      const now = performance.now(), doubled = last.signal === signal && now - last.at < SAME_SIGNAL_MS;
      last = { signal, at: now };
      if (doubled) return;
      if (closing) {
        say(`bowout: ${signal} again, exiting now`, { type: "forced", signal });
        leave(128 + (constants.signals[signal] ?? 0));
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

/** server.close() returns the server, not a promise, so wait for the server itself. Promise.all() and allSettled() of several give a list. */
function closed(server) {
  if (Array.isArray(server)) return Promise.all(server.map(s => closed(s?.status === "fulfilled" ? s.value : s)));
  if (!(server instanceof Server)) return;
  return new Promise(resolve => {
    const check = () => {
      if (server.listening) return;
      server.getConnections((_, open) => {
        if (open) return;
        clearInterval(timer);
        resolve();
      });
    };
    const timer = setInterval(check, 50);
    check();
  });
}

/**
 * server.close() drops the connections that are idle at that moment. The others stay open after their answer, for as long as the
 * keep-alive timeout or the client wants. This closes them after their answer, for every HTTP server that no longer listens.
 */
function releaseConnections() {
  const servers = new Set(), silent = new Map();
  const add = server => {
    if (!server?.closeIdleConnections || servers.has(server)) return;
    servers.add(server);
    closeIdleGently(server, look);
  };
  const look = () => {
    for (const handle of handles()) add(handle.server);
    for (const server of servers) {
      if (server.listening) continue;
      // Browsers and proxies also open connections in advance. Before version 26.4, Node.js does not count those as idle.
      for (const socket of clientsOf(server)) {
        askToLeave(socket);
        if (socket.bytesRead > 0) continue;
        if (!silent.has(socket)) silent.set(socket, performance.now());
        else if (performance.now() - silent.get(socket) > FIRST_REQUEST_MS) socket.destroy();
      }
    }
  };
  subscribe("http.server.request.start", ({ server, socket, response }) => {
    add(server);
    // Sent while an earlier one waits for its answer (pipelining). After "Connection: close" on that answer, this one would be lost.
    const { _httpMessage: earlier } = socket;
    if (earlier !== response && asked.delete(earlier)) earlier.shouldKeepAlive = true;
    if (!server.listening && !response.headersSent) response.setHeader("Connection", "close");
  });
  subscribe("http.server.response.finish", ({ server, socket, request, response }) => {
    if (server.listening) return;
    // After "Connection: close", Node.js closes the connection right now. If a part of the request is still unread, such as a body
    // that the service ignores, the system then resets it, and the client loses the rest of the answer. So read that first.
    if (!request.complete) response._last = false;
    // The client may have sent its next request already. That one gets an answer too, and the header above.
    setTimeout(() => { if (!socket._httpMessage) socket.destroySoon(); }, REUSE_MS);
  });
  look();
  setInterval(look, REUSE_MS);
}

/** Answers that askToLeave() changed. */
const asked = new WeakSet();

/**
 * Tells a client that waits for an answer to use another connection afterwards. Without this it sends its next request here, which
 * may take longer than the time that is left. A client that has sent that request already (pipelining) must get both answers.
 */
function askToLeave({ _httpMessage: answer, parser }) {
  if (!answer?.shouldKeepAlive || parser?.incoming !== answer.req) return;
  answer.shouldKeepAlive = false; // Node.js then adds "Connection: close".
  asked.add(answer);
}

/**
 * server.close() calls closeIdleConnections(), which cuts off two kinds of requests: one that is on its way at that moment, and in
 * most Node.js versions also one whose answer is still being sent (https://github.com/nodejs/node/pull/67915). This one waits a
 * moment, and leaves both alone.
 */
function closeIdleGently(server, onClose) {
  const list = connectionList(server);
  if (!list?.idle) return;
  server.closeIdleConnections = () => {
    setImmediate(onClose); // The server has stopped listening by then.
    const before = new Set(list.idle());
    setTimeout(() => {
      for (const connection of list.idle()) {
        const { socket } = connection;
        if (before.has(connection) && socket && (!socket._httpMessage || socket._httpMessage.writableFinished)) socket.destroy();
      }
    }, REUSE_MS);
  };
}

const connectionList = server => server[Object.getOwnPropertySymbols(server).find(s => s.description === "http.server.connections")];

/** The open connections of an HTTP server. For HTTPS, Node.js only lists them after the handshake, so look at the plain ones too. */
function clientsOf(server) {
  const listed = connectionList(server)?.all?.().map(c => c.socket).filter(Boolean) ?? [];
  return new Set([...listed, ...handles().filter(h => h.server === server)]);
}

/** How many requests this server still works on. @fastify/websocket also gives every WebSocket an answer, which it never sends. */
const unanswered = server => [...clientsOf(server)].filter(({ destroyed, _httpMessage: answer }) => !destroyed && answer && !answer.writableFinished && !answer.req?.upgrade).length;

/** Internal to Node.js, so everything that uses it must also work when this is empty. */
const handles = () => (process._getActiveHandles?.() ?? []).filter(h => !h.destroyed);

const address = (host, port) => `${host.includes(":") ? `[${host}]` : host}:${port}`;

/**
 * What still holds the process open: addresses it is connected to, those it is still trying to reach (or names, while it looks them
 * up), and how many clients are connected to it.
 */
function openConnections() {
  const outgoing = handles().filter(h => !h.server && h.remoteAddress && h.remotePort).map(s => address(s.remoteAddress, s.remotePort));
  // Internal to Node.js as well. A socket does not know its address before it is connected, only the request to connect does.
  const pending = (process._getActiveRequests?.() ?? []).map(r => r.constructor.name === "TCPConnectWrap" && r.address ? address(r.address, r.port) : r.hostname);
  // A client of a server that listens on a Unix socket has no address.
  const clients = handles().filter(h => h instanceof Socket && h.server instanceof Server).length;
  return { connections: [...new Set(outgoing)], connecting: [...new Set(pending.filter(p => typeof p === "string"))], clients };
}

function describe({ step, status, ms, error, connections, connecting, clients }, width) {
  const name = step.padEnd(width);
  if (status === "done") return `  ✓ ${name}  ${seconds(ms)}`;
  if (status === "failed") return `  ✗ ${name}  failed after ${seconds(ms)}: ${reason(error)}`;
  const lines = [`  ✗ ${name}  stuck, gave up after ${seconds(ms)}`];
  if (connections.length) lines.push(`    still connected to ${connections.join(", ")}`);
  if (connecting.length) lines.push(`    still trying to reach ${connecting.join(", ")}`);
  if (clients) lines.push(`    ${count(clients, "client")} still connected`);
  return lines.join("\n");
}

/**
 * The message, and the ones behind it: fetch() only says "fetch failed" and keeps the reason in `cause`. A connection that was
 * tried at several addresses, such as those of localhost, fails with an empty message and a list of errors.
 */
function why(error, depth = 0) {
  if (typeof error === "string") return error;
  if (typeof error?.message !== "string") return text(error);
  const reasons = depth > 2 ? [] : Array.isArray(error.errors) ? error.errors : error.cause ? [error.cause] : []; // An error can be its own cause.
  const behind = reasons.map(e => why(e, depth + 1)).join("; ");
  if (!error.message) return behind || String(error.code ?? error.name);
  return behind && !error.message.includes(behind) ? `${error.message} (${behind})` : error.message;
}

/** An error can throw when it is read. That must not end the shutdown halfway. */
function reason(error) {
  try { return why(error); } catch { return text(error); }
}

/** Never throws, whatever the value is. */
function text(value) {
  try { return inspect(value); } catch { return "a value that cannot be shown"; }
}

const seconds = ms => `${(ms / 1000).toFixed(1).replace(/\.0$/, "")}s`;
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** How long the report may wait, in total, for a reader that does not keep up. */
let patienceMs = 1000;

function printLine(line) {
  // A Windows console reads bytes in an old encoding and would show "Γ£ô" for "✓". This gives it text, and also writes at once.
  if (process.platform === "win32" && isatty(2)) return void process.stderr.write(`${line}\n`);
  // Written directly, because process.exit() can drop output that is still queued.
  let rest = Buffer.from(`${line}\n`);
  while (rest.length) {
    try { rest = rest.subarray(writeSync(2, rest)); } catch (error) {
      // The pipe is full, for example because the service logged a lot just before.
      if (error.code !== "EAGAIN" || patienceMs <= 0) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      patienceMs -= 10;
    }
  }
}
