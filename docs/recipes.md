# Recipes

CI runs every JavaScript block on this page as it is written. A client sends a request that takes one second, the process gets SIGTERM, and [the test](../test/recipes/recipes.test.mjs) checks that the answer still arrives and that every step finishes. The BullMQ block has to finish its running job, and is also run against a frozen Redis.

- [Express](#express)
- [Fastify](#fastify)
- [NestJS](#nestjs)
- [WebSockets](#websockets)
- [Event streams](#event-streams)
- [HTTP/2](#http2)
- [BullMQ worker](#bullmq-worker)
- [Cluster](#cluster)
- [Kubernetes](#kubernetes)
- [Uncaught errors](#uncaught-errors)
- [Next.js](#nextjs)

## Express

```js
import express from "express";
import { bowout } from "bowout";

const app = express();
app.get("/", (req, res) => setTimeout(() => res.send("done"), 1000));
const server = app.listen(process.env.PORT);

bowout()
  .step("finish requests", () => server.close());
```

`server.close()` is enough. bowout waits until the last request is answered and closes the connections after their last answer.

## Fastify

```js
import Fastify from "fastify";
import { bowout } from "bowout";

const app = Fastify({ return503OnClosing: false });
app.get("/", async () => {
  await new Promise(resolve => setTimeout(resolve, 1000));
  return "done";
});
await app.listen({ port: process.env.PORT, host: "0.0.0.0" });

bowout()
  .step("close Fastify", () => app.close());
```

With `return503OnClosing: false`, Fastify still answers a request that arrives on an open connection just after the signal. By default it answers it with a 503 error.

Set `host`. Without it Fastify listens on `localhost` only, which nothing outside a container can reach.

`app.close()` also runs your `onClose` hooks. If a hook closes the database, a frozen database shows up as "close Fastify". To see it by name, close it in a step of its own.

## NestJS

```js
import { NestFactory } from "@nestjs/core";
import { bowout } from "bowout";
import { AppModule } from "./app.module.js";

const app = await NestFactory.create(AppModule);
await app.listen(process.env.PORT);

bowout()
  .step("close NestJS", () => app.close());
```

Leave out `app.enableShutdownHooks()`. It listens for the same signals, and when it is done it ends the process itself, before your later steps have run. Your `onModuleDestroy` and `onApplicationShutdown` hooks still run, because `app.close()` calls them.

## WebSockets

`server.close()` does not end WebSocket connections, so close them in the step before:

```js
import http from "node:http";
import { WebSocketServer } from "ws";
import { bowout } from "bowout";

const server = http.createServer((req, res) => setTimeout(() => res.end("done"), 1000)).listen(process.env.PORT);
const sockets = new WebSocketServer({ server });

bowout()
  .step("close WebSockets", () => { for (const client of sockets.clients) client.close(1001, "restarting"); })
  .step("finish requests", () => server.close());
```

If you forget it, the report says `1 client still connected`.

Event streams have the same problem, and their own recipe below.

## Event streams

The answer of an event stream (SSE) never ends by itself, so `server.close()` waits for it until the time is over. End the streams yourself:

```js
import http from "node:http";
import { bowout } from "bowout";

const streams = new Set();
const server = http.createServer((req, res) => {
  if (req.url !== "/events") return setTimeout(() => res.end("done"), 1000);
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write("data: hello\n\n");
  streams.add(res);
  res.once("close", () => streams.delete(res));
}).listen(process.env.PORT);

bowout()
  .step("finish requests", () => {
    server.close();
    for (const res of streams) res.end();
    return server;
  });
```

Close the server first. An `EventSource` in a browser connects again when its stream ends, and should then reach another process.

## HTTP/2

An HTTP/2 client keeps its connection open. On Node.js 22 `server.close()` waits for the client to leave, so the server is reported as stuck. End the connections yourself:

```js
import http2 from "node:http2";
import { bowout } from "bowout";

const server = http2.createServer((req, res) => setTimeout(() => res.end("done"), 1000)).listen(process.env.PORT);
const sessions = new Set();
server.on("session", session => {
  sessions.add(session);
  session.once("close", () => sessions.delete(session));
});

bowout()
  .step("finish requests", () => {
    server.close();
    for (const session of sessions) session.close();
    return server;
  });
```

`session.close()` answers the open requests first. Node.js 24 does this by itself, but there `server.close()` returns nothing. So always `return server`: with `() => server.close()` the step is finished at once, and the open requests are cut off.

## BullMQ worker

```js
import { Worker } from "bullmq";
import { bowout } from "bowout";

const connection = { host: "127.0.0.1", port: Number(process.env.REDIS_PORT) };
const worker = new Worker("mail", async () => {
  await new Promise(resolve => setTimeout(resolve, 1000));
}, { connection });
worker.on("error", error => console.error(error.message));

bowout({ limit: "8s" })
  .step("finish running jobs", () => worker.close())
  .step("send logs", () => console.log("logs sent"));
```

BullMQ 6 needs `ioredis` installed next to it. `worker.close()` waits for the jobs that are running. With these two steps they get up to 7.2 of the 8 seconds. Raise `limit` if your jobs take longer.

## Cluster

With `node:cluster`, a platform sends the signal to the primary only. If that one just ends, its workers end with it, and their open requests are cut off. So the primary passes the signal on and waits:

```js
import cluster from "node:cluster";
import { once } from "node:events";
import http from "node:http";
import { bowout } from "bowout";

if (cluster.isPrimary) {
  for (let i = 0; i < 2; i++) cluster.fork();

  bowout({ limit: "9s" })
    .step("stop workers", () => Promise.all(Object.values(cluster.workers).map(worker => {
      worker.process.kill("SIGTERM");
      return once(worker, "exit");
    })));
} else {
  const server = http.createServer((req, res) => setTimeout(() => res.end("done"), 1000)).listen(process.env.PORT);

  process.on("SIGINT", () => {}); // Ctrl-C reaches the workers too. The primary tells them when to stop.
  bowout({ limit: "8s", signals: ["SIGTERM"] })
    .step("finish requests", () => server.close());
}
```

Give the primary a little more time than its workers. If you start a new worker when one exits, do not do that during the shutdown.

On Windows, `worker.process.kill()` ends the worker at once and cuts off its requests. There, use `worker.send("stop")` in the primary and `process.on("message", () => app.exit())` in the workers, where `app` is what `bowout()` returns.

## Kubernetes

Kubernetes sends SIGTERM and stops routing traffic to the pod at the same moment. New requests can therefore still arrive for a few seconds. Wait before you close the server:

```js
import http from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { bowout } from "bowout";

const server = http.createServer((req, res) => setTimeout(() => res.end("done"), 1000)).listen(process.env.PORT);

bowout({ limit: "25s" })
  .step("wait for traffic to move", () => wait(5000))
  .step("finish requests", () => server.close());
```

- Keep `limit` below `terminationGracePeriodSeconds`, which is 30 by default. When that time is over, Kubernetes kills the process and nothing is printed.
- From Kubernetes 1.30 you can let a `preStop` hook wait instead of the first step. It uses up the same 30 seconds, so lower `limit` by as much:

```yaml
lifecycle:
  preStop:
    sleep:
      seconds: 5
```

- The signal must reach Node.js. In a Dockerfile write `CMD ["node", "server.js"]`, not `CMD node server.js` or `CMD ["npm", "start"]`. Both start a shell first, and the one in Debian images such as `node:24-slim` does not pass the signal on: requests are cut off, and there is no report.

## Uncaught errors

By default an uncaught error ends the process at once, as it always does in Node.js. To close your steps first:

```js
import http from "node:http";
import { bowout } from "bowout";

const server = http.createServer((req, res) => setTimeout(() => res.end("done"), 1000)).listen(process.env.PORT);

bowout({ uncaught: true })
  .step("finish requests", () => server.close());
```

The error is printed and the exit code is 1. After an uncaught error the state of your program is unknown, so keep the steps simple: do not save data that may be wrong.

## Next.js

For a standalone build (`output: "standalone"`). Its `server.js` does not hand out the HTTP server, so look for it at the shutdown. Put this in `instrumentation.js`:

```js
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { Server } = await import("node:http");
  const { bowout } = await import("bowout");

  bowout()
    // An internal function of Node.js, because Next.js offers no other way to its server.
    .step("finish requests", () => process._getActiveHandles().filter(h => h instanceof Server).map(server => server.close()))
    .step("close database", () => console.log("your code here"));
}
```

An earlier version of this recipe took the server from the first request. Do not use it: Next.js can get that request before it runs this file, and a shutdown then cuts it off.

Start it with `NEXT_MANUAL_SIG_HANDLE=true node server.js`. Without that variable Next.js handles the signal too, and ends the process when it is done.

This does not wait for [`after()`](https://nextjs.org/docs/app/api-reference/functions/after) callbacks, which Next.js does when it handles the signal itself. If you use `after()` and have nothing else to close, leave the shutdown to Next.js.
