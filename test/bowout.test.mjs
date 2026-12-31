import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const entry = new URL("../src/index.mjs", import.meta.url).href;
const windows = process.platform === "win32";
/**
 * Sends the process a signal. On Windows, one process cannot send another a signal that it can handle, so there the service starts its
 * own handlers when it reads the name of the signal.
 */
const send = (child, signal) => windows ? child.stdin.write(signal) : child.kill(signal);
const sendItself = signal => windows ? `process.emit("${signal}", "${signal}")` : `process.kill(process.pid, "${signal}")`;
const listen = windows ? 'process.stdin.on("data", d => process.emit(String(d), String(d)));' : "";

/** Runs `code` as its own process, sends the signals once it prints "ready", and reports how it ended. */
async function run(code, { signals = ["SIGTERM"], type = "module", onReady } = {}) {
  const setup = type === "module" ? `import { bowout } from ${JSON.stringify(entry)};` : `const { bowout } = require(${JSON.stringify(fileURLToPath(entry))});`;
  const child = spawn(process.execPath, [`--input-type=${type}`, "-e", `${setup}\n${listen}\nsetInterval(() => {}, 1000); // A service that keeps running.\nconst never = () => new Promise(() => {});\n${code}\nconsole.log("ready");`]);
  let out = "", err = "", started;
  child.stderr.on("data", d => { err += d; });
  child.stdout.on("data", async d => {
    out += d;
    if (started || !out.includes("ready")) return;
    started = performance.now();
    await onReady?.(out);
    for (const signal of signals) { send(child, signal); await new Promise(r => setTimeout(r, 150)); }
  });
  const guard = setTimeout(() => child.kill("SIGKILL"), 10_000);
  const [exitCode, killedBy] = await new Promise(r => child.once("close", (...end) => r(end)));
  clearTimeout(guard);
  return { exitCode, killedBy, out, err, ms: performance.now() - started };
}

/** A database that accepts connections and never answers. */
async function frozenDatabase() {
  const server = net.createServer(socket => socket.on("error", () => {})).listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  return { port: server.address().port, stop: () => server.close() };
}

const major = Number(process.versions.node.split(".")[0]);
const port = out => Number(/port=(\d+)/.exec(out)[1]);
const slowServer = ms => `
      import http from "node:http";
      const server = http.createServer((_, res) => setTimeout(() => res.end("finished"), ${ms})).listen(0, "127.0.0.1");
      await new Promise(r => server.once("listening", r));
      console.log("port=" + server.address().port);`;

/** A certificate for this test run only. */
function certificate() {
  const folder = mkdtempSync(join(tmpdir(), "bowout-")), key = join(folder, "key.pem"), cert = join(folder, "cert.pem");
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-subj", "/CN=localhost", "-days", "1"], { stdio: "ignore" });
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(folder, { recursive: true });
  }
}

/** Opens a connection and sends nothing. */
async function connect(out) {
  const client = net.connect(port(out), "127.0.0.1").on("error", () => {});
  await new Promise(r => client.once("connect", r));
  return client;
}

/** Checks how long the report says a step took. The upper bounds leave room for slow machines. */
function took(r, step, atLeast, below) {
  const seconds = Number(new RegExp(`[✓✗] ${step} .*?([\\d.]+)s`).exec(r.err)?.[1]);
  assert.ok(seconds >= atLeast && seconds < below, `${step} took ${seconds}s, expected ${atLeast} to ${below}\n${r.err}`);
}

describe("bowout", { concurrency: 4 }, () => {
  it("runs the steps in order and exits with 0", async () => {
    const r = await run(`
      bowout().step("first", async () => { await new Promise(r => setTimeout(r, 100)); console.log("1"); }).step("second", () => console.log("2"));`);
    assert.equal(r.exitCode, 0);
    assert.match(r.out, /1\n2\n/);
    assert.match(r.err, /^bowout: SIGTERM, closing 2 steps in at most 8s\n  ✓ first   [\d.]+s\n  ✓ second  [\d.]+s\nbowout: exiting after [\d.]+s\n$/);
  });

  it("waits for the requests a server is still answering", async () => {
    let answer;
    const r = await run(`
      import http from "node:http";
      const server = http.createServer((_, res) => setTimeout(() => res.end("finished"), 600)).listen(0, "127.0.0.1");
      await new Promise(r => server.once("listening", r));
      console.log("port=" + server.address().port);
      bowout().step("server", () => server.close()).step("after", () => console.log("after"));`, {
      onReady: async out => {
        answer = fetch(`http://127.0.0.1:${/port=(\d+)/.exec(out)[1]}/`).then(res => res.text());
        await new Promise(r => setTimeout(r, 200));
      },
    });
    assert.equal(await answer, "finished");
    assert.equal(r.exitCode, 0);
    // Without dropping the idle keep-alive connection this takes several seconds.
    took(r, "server", 0.2, 2);
  });

  for (const [when, delay] of [["after the signal", 400], ["before the signal", 0]]) it(`sends a large answer that was started ${when} to a slow client completely`, async () => {
    const size = 64 * 1024 * 1024;
    let received;
    const r = await run(`
      import http from "node:http";
      const server = http.createServer((_, res) => setTimeout(() => res.end(Buffer.alloc(${size})), ${delay})).listen(0, "127.0.0.1");
      await new Promise(r => server.once("listening", r));
      console.log("port=" + server.address().port);
      bowout().step("server", () => server.close());`, {
      onReady: async out => {
        received = new Promise((resolve, reject) => {
          http.get({ port: port(out), host: "127.0.0.1", agent: new http.Agent({ keepAlive: true }) }, res => {
            let bytes = 0;
            res.on("data", d => { bytes += d.length; }).on("end", () => resolve(bytes)).on("error", () => reject(new Error(`cut off after ${bytes} bytes`)));
            res.pause();
            setTimeout(() => res.resume(), 1000); // Slow.
          }).on("error", reject);
        });
        received.catch(() => {});
        await new Promise(r => setTimeout(r, 200));
      },
    });
    assert.equal(await received, size);
    assert.equal(r.exitCode, 0, r.err);
  });

  for (const all of ["all", "allSettled"]) it(`waits for several servers that one step closes with Promise.${all}()`, async () => {
    let answers;
    const r = await run(`
      import http from "node:http";
      const start = async () => {
        const server = http.createServer((_, res) => setTimeout(() => res.end("finished"), 600)).listen(0, "127.0.0.1");
        await new Promise(r => server.once("listening", r));
        return server;
      };
      const api = await start(), admin = await start();
      console.log("ports=" + api.address().port + "," + admin.address().port);
      bowout().step("servers", () => Promise.${all}([api.close(), admin.close()]));`, {
      onReady: async out => {
        answers = Promise.allSettled(/ports=(.*)/.exec(out)[1].split(",").map(p => fetch(`http://127.0.0.1:${p}/`).then(res => res.text())));
        await new Promise(r => setTimeout(r, 200));
      },
    });
    assert.deepEqual((await answers).map(a => a.value ?? a.reason.message), ["finished", "finished"]);
    assert.equal(r.exitCode, 0, r.err);
  });

  it("drops idle connections of a server that a step closes in its own way", async () => {
    let answer;
    const r = await run(`
      ${slowServer(500)}
      bowout().step("server", () => new Promise(r => server.close(r)));`, {
      onReady: async out => {
        answer = fetch(`http://127.0.0.1:${port(out)}/`).then(res => res.text());
        await new Promise(r => setTimeout(r, 200));
      },
    });
    assert.equal(await answer, "finished");
    assert.equal(r.exitCode, 0);
    took(r, "server", 0.2, 2);
  });

  it("does not wait for a connection that was opened in advance and never used", async () => {
    let client;
    const r = await run(`
      ${slowServer(0)}
      bowout().step("server", () => server.close());`, {
      onReady: async out => {
        client = await connect(out);
        await new Promise(r => setTimeout(r, 200));
      },
    });
    client.destroy();
    assert.equal(r.exitCode, 0, r.err);
    took(r, "server", 0, 3); // Node.js 26 drops it at once.
  });

  it("does not wait for an HTTPS connection that was opened in advance and never used", async () => {
    let client;
    const r = await run(`
      import https from "node:https";
      const server = https.createServer(${JSON.stringify(certificate())}, () => {}).listen(0, "127.0.0.1");
      await new Promise(r => server.once("listening", r));
      console.log("port=" + server.address().port);
      bowout().step("server", () => server.close());`, {
      onReady: async out => {
        client = tls.connect({ port: port(out), host: "127.0.0.1", rejectUnauthorized: false }).on("error", () => {});
        await new Promise(r => client.once("secureConnect", r));
        await new Promise(r => setTimeout(r, 200));
      },
    });
    client.destroy();
    assert.equal(r.exitCode, 0, r.err);
    took(r, "server", 0, 3);
  });

  it("answers a request that arrives late on a connection opened in advance", { skip: major >= 26 && "Node.js 26 drops such a connection itself" }, async () => {
    let answer;
    const r = await run(`
      ${slowServer(700)}
      bowout().step("server", () => server.close());`, {
      onReady: async out => {
        const client = await connect(out);
        answer = new Promise(r => { let text = ""; client.on("data", d => { text += d; }).on("close", () => r(text)); });
        await new Promise(r => setTimeout(r, 200));
        setTimeout(() => client.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"), 100); // Just after the signal.
      },
    });
    assert.match(await answer, /connection: close[^]*finished/i);
    assert.equal(r.exitCode, 0, r.err);
  });

  it("answers a request that was on its way on an idle connection", async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const get = port => new Promise((resolve, reject) => http.get({ port, host: "127.0.0.1", agent }, res => res.on("data", () => {}).on("end", () => resolve(res.headers.connection))).on("error", reject));
    let second;
    const r = await run(`
      ${slowServer(20)}
      bowout().step("server", () => server.close());`, {
      onReady: async out => {
        assert.equal(await get(port(out)), "keep-alive");
        await new Promise(r => setTimeout(r, 100));
        setTimeout(() => { second = get(port(out)); second.catch(() => {}); }, 30); // Just after the signal.
      },
    });
    assert.equal(await second, "close");
    assert.equal(r.exitCode, 0, r.err);
  });

  it("asks a client that never pauses to stop using its connection, without cutting off a request", async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const failures = [];
    let answered = 0;
    const r = await run(`
      ${slowServer(80)}
      bowout().step("server", () => server.close());`, {
      onReady: async out => {
        (function next() {
          http.get({ port: port(out), host: "127.0.0.1", agent }, res => { answered++; res.resume().on("end", next); }).on("error", e => failures.push(e.code));
        })();
        await new Promise(r => setTimeout(r, 300));
      },
    });
    agent.destroy();
    assert.ok(answered > 1);
    assert.equal(r.exitCode, 0, r.err);
    assert.deepEqual(failures, ["ECONNREFUSED"]); // A new connection is refused. No open request was dropped.
    took(r, "server", 0, 1.5);
  });

  it("answers an open request in a way that the client does not send its next one here", async () => {
    // The next request would take longer than the time that is left, and be cut off.
    let first, next;
    const r = await run(`${slowServer(2500)}
      bowout({ limit: "4s" }).step("close server", () => server.close());`, {
      onReady: async out => {
        const agent = new http.Agent({ keepAlive: true });
        const get = () => new Promise(resolve => {
          http.get({ host: "127.0.0.1", port: port(out), agent }, res => res.resume().on("end", () => resolve(res.headers.connection)))
            .on("error", error => resolve(error.code));
        });
        first = get();
        next = first.then(() => new Promise(setImmediate)).then(get);
        await new Promise(r => setTimeout(r, 200));
      },
    });
    assert.equal(await first, "close");
    assert.equal(await next, "ECONNREFUSED"); // Another process would answer it.
    assert.match(r.err, /✓ close server/);
    assert.equal(r.exitCode, 0);
  });

  it("answers two requests that a client sent at once", async () => {
    let text = "";
    const r = await run(`${slowServer(700)}
      bowout().step("close server", () => server.close());`, {
      onReady: async out => {
        const client = (await connect(out)).setEncoding("utf8").on("data", d => { text += d; });
        client.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n".repeat(2));
        await new Promise(r => setTimeout(r, 200));
      },
    });
    assert.equal(text.match(/finished/g)?.length, 2);
    assert.equal(r.exitCode, 0);
  });

  it("answers a request that a client sends during the shutdown, before it has the answer to the one before", async () => {
    let text = "";
    const r = await run(`${slowServer(900)}
      bowout().step("close server", () => server.close());`, {
      onReady: async out => {
        const client = (await connect(out)).setEncoding("utf8").on("data", d => { text += d; });
        client.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
        await new Promise(r => setTimeout(r, 200));
        setTimeout(() => client.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n"), 300);
      },
    });
    assert.equal(text.match(/finished/g)?.length, 2, text);
    assert.equal(r.exitCode, 0);
  });

  it("sends the whole answer when the service did not read the body of the request", async () => {
    // Node.js would close the connection right after the answer, and the system then resets it, because the body is still unread.
    const size = 1_000_000, clients = 10;
    let received;
    const r = await run(`
      import http from "node:http";
      const server = http.createServer((_, res) => setTimeout(() => res.end(Buffer.alloc(${size})), 500)).listen(0, "127.0.0.1");
      await new Promise(r => server.once("listening", r));
      console.log("port=" + server.address().port);
      bowout().step("close server", () => server.close());`, {
      onReady: async out => {
        received = Promise.all(Array.from({ length: clients }, async () => {
          const client = await connect(out);
          let bytes = 0;
          client.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${size}\r\n\r\n`);
          client.write(Buffer.alloc(size));
          client.on("data", d => { bytes += d.length; client.pause(); setTimeout(() => client.resume(), 10); }); // A slow reader.
          await new Promise(r => client.once("close", r));
          return bytes;
        }));
        await new Promise(r => setTimeout(r, 200));
      },
    });
    for (const bytes of await received) assert.ok(bytes > size, `only ${bytes} bytes arrived`);
    assert.equal(r.exitCode, 0);
  });

  it("counts the clients that keep a server open", async () => {
    const r = await run(`
      import http from "node:http";
      const server = http.createServer(() => {}).listen(0, "127.0.0.1");
      await new Promise(r => server.once("listening", r));
      console.log("port=" + server.address().port);
      bowout({ limit: "400ms" }).step("server", () => server.close());`, {
      onReady: async out => {
        fetch(`http://127.0.0.1:${/port=(\d+)/.exec(out)[1]}/`).catch(() => {});
        await new Promise(r => setTimeout(r, 200));
      },
    });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /✗ server  stuck, gave up after [\d.]+s\n    1 client still connected/);
  });

  it("says which step did not wait for its server, but only if that cut off a request", async () => {
    const ask = async out => { fetch(`http://127.0.0.1:${port(out)}/`).catch(() => {}); await new Promise(r => setTimeout(r, 200)); };
    const warning = /bowout: 1 request did not get a complete answer, because the step "http" did not wait for its server\./;
    const lost = await run(`${slowServer(3000)}
      bowout().step("http", async () => { await server.close(); }).step("last", () => {});`, { onReady: ask });
    assert.match(lost.err, warning);
    assert.match(lost.err, /✓ http/);
    assert.equal(lost.exitCode, 0);
    // The request is answered while a later step runs.
    const late = await run(`${slowServer(500)}
      bowout().step("http", () => { server.close(); }).step("last", () => new Promise(r => setTimeout(r, 1000)));`, { onReady: ask });
    // Nobody has a request open.
    const idle = await run(`${slowServer(0)}
      bowout().step("http", () => { server.close(); });`, { onReady: ask });
    const waited = await run(`${slowServer(500)}
      bowout().step("http", () => server.close());`, { onReady: ask });
    for (const r of [late, idle, waited]) { assert.doesNotMatch(r.err, /complete answer/); assert.equal(r.exitCode, 0, r.err); }
  });

  it("does not take a WebSocket or a connection that a step cut off on purpose for a request without an answer", async () => {
    // @fastify/websocket does the same with new ServerResponse() and assignSocket().
    const socket = await run(`
      import http from "node:http";
      const server = http.createServer().listen(0, "127.0.0.1"); await new Promise(r => server.once("listening", r));
      server.on("upgrade", (req, socket) => { new http.ServerResponse(req).assignSocket(socket); socket.write("HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n"); });
      console.log("port=" + server.address().port);
      bowout().step("http", () => { server.close(); });`, { onReady: async out => {
      const client = http.get({ port: port(out), host: "127.0.0.1", headers: { Connection: "Upgrade", Upgrade: "websocket" } });
      await new Promise(r => client.once("upgrade", (_, s) => { s.on("error", () => {}); r(); }));
    } });
    const cut = await run(`${slowServer(3000)}
      bowout().step("http", () => { server.close(); server.closeAllConnections(); });`, { onReady: async out => { fetch(`http://127.0.0.1:${port(out)}/`).catch(() => {}); await new Promise(r => setTimeout(r, 200)); } });
    for (const r of [socket, cut]) { assert.match(r.err, /✓ http/); assert.doesNotMatch(r.err, /complete answer/); assert.equal(r.exitCode, 0, r.err); }
  });

  it("does not wait for a server that was never started or is already closed", async () => {
    const r = await run(`
      import http from "node:http";
      const closed = http.createServer().listen(0); await new Promise(r => closed.once("listening", r));
      await new Promise(r => closed.close(r));
      bowout().step("never started", () => http.createServer().close()).step("already closed", async () => closed);`);
    assert.equal(r.exitCode, 0);
    assert.ok(r.ms < 3500, `${r.ms}`);
  });

  it("gives up on a stuck step, names the connection, and still runs the next one", async () => {
    const db = await frozenDatabase();
    const r = await run(`
      import net from "node:net";
      const db = net.connect(${db.port}, "127.0.0.1"); await new Promise(r => db.once("connect", r));
      bowout({ limit: "1s" })
        .step("database", () => new Promise(r => { db.write("bye"); db.once("data", r); }))
        .step("logs", () => console.log("logs sent"));`);
    db.stop();
    assert.equal(r.exitCode, 1);
    assert.match(r.out, /logs sent/);
    assert.match(r.err, new RegExp(`✗ database  stuck, gave up after [\\d.]+s\\n    still connected to 127\\.0\\.0\\.1:${db.port}\\n  ✓ logs`));
    took(r, "database", 0.8, 1.4);
    assert.match(r.err, /1 step did not finish/);
  });

  it("names the address that a stuck step cannot connect to, and the host name that it is looking up", async () => {
    // The kernel accepts connections for a process that is busy, until the backlog is full. After that, it lets them wait.
    const busy = spawn(process.execPath, ["-e", `
      const server = require("net").createServer().listen({ port: 0, host: "127.0.0.1", backlog: 1 }, () => { require("fs").writeSync(1, String(server.address().port)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });`]);
    try {
      const port = Number(await new Promise(r => busy.stdout.once("data", r)));
      // Windows refuses them instead, so there use an address that is kept free for documentation, where nobody answers.
      const target = windows ? { host: "192.0.2.1", port: 80 } : { host: "127.0.0.1", port };
      const r = await run(`
        import net from "node:net";
        const connect = () => net.connect(${target.port}, "${target.host}").on("error", () => {});
        bowout({ limit: "1s" }).step("save", () => { for (let i = 0; i < 10; i++) connect(); return never(); });`);
      assert.match(r.err, new RegExp(`✗ save  stuck, gave up after [\\d.]+s\n(    still connected to .*\n)?    still trying to reach ${target.host}:${target.port}\nbowout`));
    } finally {
      busy.kill("SIGKILL");
    }
    // A real lookup may fail at once, so show bowout one that is not finished.
    const lookup = await run(`
      class GetAddrInfoReqWrap { hostname = "db.internal"; }
      process._getActiveRequests = () => [new GetAddrInfoReqWrap(), { constructor: {} }];
      bowout({ limit: "300ms" }).step("save", never);`);
    assert.match(lookup.err, /gave up after [\d.]+s\n    still trying to reach db\.internal\nbowout/);
  });

  it("counts the clients of a server on a Unix socket, or a named pipe on Windows", async () => {
    const folder = mkdtempSync(join(tmpdir(), "bowout-"));
    const path = windows ? `\\\\.\\pipe\\bowout-${process.pid}` : join(folder, "http.sock");
    try {
      const r = await run(`
        import http from "node:http";
        const server = http.createServer(() => {}).listen(${JSON.stringify(path)}); await new Promise(r => server.once("listening", r));
        bowout({ limit: "400ms" }).step("server", () => server.close());`, {
        onReady: async () => { http.get({ socketPath: path, path: "/" }).on("error", () => {}); await new Promise(r => setTimeout(r, 200)); },
      });
      assert.match(r.err, /✗ server  stuck, gave up after [\d.]+s\n    1 client still connected/);
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  it("says in a cluster worker, too, which step did not wait for its server", async () => {
    const folder = mkdtempSync(join(tmpdir(), "bowout-")), worker = join(folder, "worker.mjs");
    writeFileSync(worker, `import { bowout } from ${JSON.stringify(entry)}; ${slowServer(3000)}
      const app = bowout().step("http", () => { server.close(); });
      process.on("message", () => app.exit());`);
    try {
      const r = await run(`
        import cluster from "node:cluster";
        cluster.setupPrimary({ exec: ${JSON.stringify(worker)}, execArgv: [] });
        const worker = cluster.fork();
        const { port } = await new Promise(r => worker.once("listening", r));
        fetch("http://127.0.0.1:" + port).catch(() => {});
        setTimeout(() => ${windows ? 'worker.send("stop")' : 'worker.process.kill("SIGTERM")'}, 300);
        worker.once("exit", code => process.exit(code));`, { signals: [] });
      assert.match(r.err, /1 request did not get a complete answer, because the step "http"/);
      assert.equal(r.exitCode, 0);
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  it("stays inside the limit when every step is stuck", async () => {
    const r = await run(`bowout({ limit: 900 }).step("a", never).step("b", never).step("c", never);`);
    assert.equal(r.exitCode, 1);
    assert.equal(r.err.match(/gave up after/g)?.length, 3, r.err);
    assert.ok(r.ms >= 850 && r.ms < 3000, `${r.ms}`);
  });

  it("lets a slow request use most of the time", async () => {
    let answer;
    const r = await run(`
      ${slowServer(3000)}
      bowout({ limit: "6s" }).step("server", () => server.close()).step("save", () => {}).step("logs", () => {});`, {
      onReady: async out => {
        answer = fetch(`http://127.0.0.1:${port(out)}/`).then(res => res.text());
        await new Promise(r => setTimeout(r, 100));
      },
    });
    assert.equal(await answer, "finished");
    assert.equal(r.exitCode, 0, r.err);
  });

  it("keeps time for the later steps when the first ones are stuck", async () => {
    const r = await run(`
      bowout({ limit: "4s" }).step("first", never).step("second", never)
        .step("logs", async () => { await new Promise(r => setTimeout(r, 200)); console.log("logs sent"); });`);
    took(r, "first", 3.1, 3.7);
    took(r, "second", 0.3, 0.8);
    assert.match(r.out, /logs sent/);
    assert.match(r.err, /✓ logs/);
  });

  it("gives every step a turn when there are more than ten", async () => {
    const r = await run(`const app = bowout({ limit: "1500ms" }); for (let i = 0; i < 15; i++) app.step("step " + i, () => { console.log("turn"); return never(); });`);
    assert.equal(r.out.match(/turn/g).length, 15);
    assert.equal(r.err.match(/gave up after 0\.1s/g)?.length, 15, r.err);
  });

  it("uses a step's own limit, but never more than the total", async () => {
    const r = await run(`bowout({ limit: "1s" }).step("short", never, { limit: "200ms" }).step("long", never, { limit: "1m" });`);
    took(r, "short", 0.2, 0.5);
    took(r, "long", 0.7, 1.4);
  });

  it("reports a failed step and carries on", async () => {
    const r = await run(`
      bowout().step("throws", () => { throw new Error("no connection"); }).step("rejects", async () => { throw "plain text"; }).step("last", () => console.log("last"));`);
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /✗ throws   failed after [\d.]+s: no connection\n  ✗ rejects  failed after [\d.]+s: plain text\n  ✓ last/);
    assert.match(r.out, /last/);
  });

  it("reports the reasons behind an error that does not say them itself", async () => {
    const r = await run(`
      import net from "node:net";
      const lookup = (host, options, done) => done(null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
      bowout()
        .step("two addresses", () => new Promise((_, reject) => net.connect({ host: "localhost", port: 1, lookup }).on("error", reject)))
        .step("fetch", () => fetch("http://127.0.0.1:" + 2))
        .step("no message", () => { throw Object.assign(new Error(), { code: "EPIPE" }); })
        .step("own cause", () => { const e = new Error("loop"); e.cause = e; throw e; });`);
    // Without IPv6 the second reason has another code, such as EAFNOSUPPORT or EADDRNOTAVAIL.
    assert.match(r.err, /✗ two addresses  failed after [\d.]+s: connect ECONNREFUSED 127\.0\.0\.1:1; connect E[A-Z]+ ::1:1.*\n/);
    assert.match(r.err, /✗ fetch          failed after [\d.]+s: fetch failed \(connect ECONNREFUSED 127\.0\.0\.1:2\)\n/);
    assert.match(r.err, /✗ no message     failed after [\d.]+s: EPIPE\n/);
    assert.match(r.err, /✗ own cause      failed after [\d.]+s: loop\n/);
    assert.equal(r.exitCode, 1);
  });

  it("prints the whole report when the reader of a full pipe is slow", async () => {
    const code = `import { bowout } from ${JSON.stringify(entry)};
      bowout().step("logs a lot", () => { process.stderr.write("x".repeat(65_000) + "\\n"); }).step("last", () => {}).exit();`;
    const shell = spawn("sh", ["-c", '"$0" --input-type=module -e "$1" 2>&1 | (sleep 0.5; cat)', process.execPath, code]);
    let out = "";
    shell.stdout.on("data", d => { out += d; });
    await new Promise(r => shell.once("close", r));
    assert.match(out.replace(/x+/, ""), /✓ logs a lot  [\d.]+s\n  ✓ last        [\d.]+s\nbowout: exiting after [\d.]+s\n$/);
  });

  it("tells a stuck step to stop, and survives it failing afterwards", async () => {
    const r = await run(`
      bowout({ limit: "2s" })
        .step("job", ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => { console.log("told to stop"); reject(signal.reason); })))
        .step("last", () => new Promise(r => setTimeout(r, 100)));`);
    assert.match(r.out, /told to stop/);
    assert.match(r.err, /✓ last/);
    assert.equal(r.exitCode, 1);
  });

  it("reports an uncaught error during the shutdown and still runs the remaining steps", async () => {
    const r = await run(`
      bowout()
        .step("breaks", async () => { Promise.reject(new Error("connection lost")); await new Promise(r => setTimeout(r, 50)); })
        .step("logs", () => console.log("logs sent"));`);
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /bowout: uncaught error: Error: connection lost\n    at /);
    assert.match(r.err, /✓ breaks/);
    assert.match(r.out, /logs sent/);
  });

  it("leaves an uncaught error to Node.js before the shutdown", async () => {
    const r = await run(`bowout().step("only", () => console.log("closing")); setTimeout(() => { throw new Error("bug"); }, 50);`, { signals: [] });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /Error: bug/);
    assert.doesNotMatch(r.out, /closing/);
  });

  it("starts the shutdown after an uncaught error when asked to, and prints the error even without a log", async () => {
    for (const log of ["undefined", "false"]) {
      const r = await run(`bowout({ uncaught: true, log: ${log} }).step("only", () => console.log("closing")); setTimeout(() => { throw new Error("bug"); }, 50);`, { signals: [] });
      assert.equal(r.exitCode, 1);
      assert.match(r.err, /bowout: uncaught error: Error: bug/);
      assert.match(r.out, /closing/);
      assert.equal(/closing 1 step/.test(r.err), log === "undefined");
    }
  });

  it("exits at once on a second signal", async () => {
    const r = await run(`bowout({ limit: "9s" }).step("stuck", never);`, { signals: ["SIGTERM", "SIGINT"] });
    assert.equal(r.exitCode, 130);
    assert.match(r.err, /SIGINT again, exiting now/);
    assert.ok(r.ms < 5000, `${r.ms}`);
  });

  it("takes the same signal twice in a row as one, but still exits when it comes again later", async () => {
    // As under nodemon: the terminal sends Ctrl-C to all processes, and the parent passes it on a few milliseconds later.
    const twice = `setTimeout(() => { ${sendItself("SIGINT")}; setTimeout(() => ${sendItself("SIGINT")}, 5); }, 50);`;
    const once = await run(`bowout().step("save", async () => { await new Promise(r => setTimeout(r, 300)); console.log("saved"); }); ${twice}`, { signals: [] });
    assert.match(once.out, /saved/);
    assert.equal(once.exitCode, 0, once.err);
    const again = await run(`bowout().step("stuck", never); ${twice} setTimeout(() => ${sendItself("SIGINT")}, 600);`, { signals: [] });
    assert.equal(again.exitCode, 130, again.err);
  });

  it("can be started from code, once, with an exit code", async () => {
    const r = await run(`const app = bowout().step("only", () => console.log("closing")); app.exit(3, "bad config"); app.exit(4);`, { signals: [] });
    assert.equal(r.exitCode, 3);
    assert.equal(r.out.match(/closing/g).length, 1);
    assert.match(r.err, /bowout: bad config, closing 1 step/);
  });

  it("does not start twice when a step asks for an exit", async () => {
    const r = await run(`const app = bowout().step("asks again", () => { console.log("closing"); app.exit(5); });`);
    assert.equal(r.exitCode, 0);
    assert.equal(r.out.match(/closing/g).length, 1);
  });

  it("hands every line to a custom logger as data, and ignores a logger that throws", async () => {
    const r = await run(`bowout({ limit: 300, log: (line, entry) => { console.log(JSON.stringify(entry)); throw new Error("logger"); } }).step("stuck", never);`);
    const entries = r.out.split("\n").filter(l => l.startsWith("{")).map(l => JSON.parse(l));
    assert.deepEqual(entries.map(e => e.type), ["start", "step", "end"]);
    assert.equal(entries[1].status, "stuck");
    assert.deepEqual([entries[1].connections, entries[1].clients], [[], 0]);
    assert.equal(entries[2].exitCode, 1);
    assert.equal(r.err, "");
  });

  it("still exits when the logger returns a promise that rejects", async () => {
    // The second logger does not hand out its promise, so each rejection is an uncaught error, which is logged again.
    for (const [log, exitCode] of [["async () => { throw new Error('no log'); }", 0], ["() => { Promise.reject(new Error('no log')); }", 1]]) {
      const r = await run(`bowout({ log: ${log} }).step("only", () => new Promise(r => setTimeout(r, 100)));`);
      assert.deepEqual([r.exitCode, r.killedBy], [exitCode, null]);
    }
  });

  it("still exits when an exit listener throws", async () => {
    const listener = `process.on("exit", () => { throw new Error("listener"); });`;
    const r = await run(`${listener} bowout().step("only", () => {});`);
    assert.deepEqual([r.exitCode, r.killedBy], [1, null]);
    assert.match(r.err, /error in an "exit" listener: Error: listener/);
    const forced = await run(`${listener} bowout().step("stuck", never);`, { signals: ["SIGTERM", "SIGINT"] });
    assert.deepEqual([forced.exitCode, forced.killedBy], [130, null]);
  });

  it("still exits when a step throws something that is not an error", async () => {
    const r = await run(`bowout().step("empty", () => { throw Object.create(null); }).step("object", () => { throw { code: 5 }; }).step("last", () => console.log("last"));`);
    assert.deepEqual([r.exitCode, r.killedBy], [1, null]);
    assert.match(r.err, /✗ empty   failed after [\d.]+s: \[Object: null prototype\] {}\n  ✗ object  failed after [\d.]+s: { code: 5 }/);
    assert.match(r.out, /last/);
  });

  it("can be started with an error, which is printed", async () => {
    const r = await run(`const app = bowout().step("only", () => console.log("closing")); Promise.reject(new Error("no config")).catch(app.exit);`, { signals: [] });
    assert.deepEqual([r.exitCode, r.killedBy], [1, null]);
    assert.match(r.err, /bowout: error: Error: no config\n    at /);
    assert.match(r.out, /closing/);
  });

  it("explains wrong usage", async () => {
    const r = await run(`
      const fails = f => { try { f(); console.log("no error"); } catch (e) { console.log(e.message); } };
      fails(() => bowout({ limit: "20 seconds" }));
      fails(() => bowout({ limit: 0 }));
      const app = bowout();
      fails(() => bowout());
      fails(() => app.step("no function"));
      fails(() => app.exit({}));`);
    assert.match(r.out, /"20 seconds" is not a time limit.*\n.*"0" is not a time limit.*\n.*already set up.*\n.*use \.step.*\n.*{} is not an exit code/);
  });

  it("refuses options that would only show at the shutdown that they are wrong", async () => {
    const r = await run(`
      const fails = f => { try { f(); console.log("no error"); } catch (e) { console.log(e.name + ": " + e.message); } };
      fails(() => bowout("20s"));
      fails(() => bowout(null));
      fails(() => bowout({ limit: "40000m" }));
      fails(() => bowout({ log: { info() {} } }));
      fails(() => bowout({ signals: "SIGTERM" }));
      ${windows ? "" : 'fails(() => bowout({ signals: ["SIGTREM"] }));'} // Node.js on Windows does not know all signals, so bowout accepts it there.
      fails(() => bowout({ signals: ["SIGKILL"] }));
      const app = bowout({ log: false }); // None of the above counts as set up.
      fails(() => app.step("one", () => {}, "2s"));`);
    const lines = r.out.split("\n");
    for (const [i, part] of ["'20s' is not an options object", "null is not an options object", '"40000m" is not a time limit', '"log" must be a function', '"signals" must be a list', ...(windows ? [] : ["'SIGTREM' is not a signal"]), "no process can handle SIGKILL", "'2s' is not an options object"].entries()) {
      assert.ok(lines[i].startsWith("TypeError: bowout: ") && lines[i].includes(part), `${lines[i]}\nexpected: ${part}`);
    }
    assert.equal(r.exitCode, 0, r.err);
  });

  it("accepts signals that only another system has", async () => {
    const r = await run(`bowout({ signals: ["SIGTERM", "SIGBREAK", "SIGINFO", "SIGPWR"] }).step("only", () => {});`);
    assert.match(r.err, /SIGTERM, closing 1 step.*\n.*✓ only/);
    assert.equal(r.exitCode, 0, r.err);
  });

  it("leaves after a step failed with an error that throws when it is read", async () => {
    const r = await run(`bowout().step("bad", () => { throw { get message() { throw new Error("no"); } }; }).step("last", () => {});`);
    assert.match(r.err, /✗ bad .*failed after 0s: .*\n.*✓ last/);
    assert.equal(r.exitCode, 1, r.err);
  });

  it("works with require()", async () => {
    const r = await run(`bowout().step("only", () => {});`, { type: "commonjs" });
    assert.equal(r.exitCode, 0, r.err);
    assert.match(r.err, /✓ only/);
  });
});
