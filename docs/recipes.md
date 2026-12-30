# Recipes

CI runs every JavaScript block on this page as it is written. A client sends a request that takes one second, the process gets SIGTERM, and [the test](../test/recipes/recipes.test.mjs) checks that the answer still arrives and that every step finishes. The BullMQ block has to finish its running job, and is also run against a frozen Redis.

- [Express](#express)
- [Fastify](#fastify)
- [NestJS](#nestjs)
- [WebSockets](#websockets)
- [BullMQ worker](#bullmq-worker)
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

const app = Fastify();
app.get("/", async () => {
  await new Promise(resolve => setTimeout(resolve, 1000));
  return "done";
});
await app.listen({ port: process.env.PORT, host: "0.0.0.0" });

bowout()
  .step("close Fastify", () => app.close());
```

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
  .step("finish running jobs", () => worker.close(), { limit: "6s" })
  .step("send logs", () => console.log("logs sent"));
```

BullMQ 6 needs `ioredis` installed next to it. `worker.close()` waits for the jobs that are running. Give that step most of the time, and keep some for the steps after it.

## Kubernetes

Kubernetes sends SIGTERM and stops routing traffic to the pod at the same moment. New requests can therefore still arrive for a few seconds. Wait before you close the server:

```js
import http from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { bowout } from "bowout";

const server = http.createServer((req, res) => setTimeout(() => res.end("done"), 1000)).listen(process.env.PORT);

bowout({ limit: "25s" })
  .step("wait for traffic to move", () => wait(5000))
  .step("finish requests", () => server.close(), { limit: "12s" });
```

- Keep `limit` below `terminationGracePeriodSeconds`, which is 30 by default. When that time is over, Kubernetes kills the process and nothing is printed.
- From Kubernetes 1.30 you can let a `preStop` hook wait instead of the first step. It uses up the same 30 seconds, so lower `limit` by as much:

```yaml
lifecycle:
  preStop:
    sleep:
      seconds: 5
```

- The signal must reach Node.js. In a Dockerfile write `CMD ["node", "server.js"]`, not `CMD node server.js`, which starts a shell first.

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

There is no full recipe. The `server.js` of a standalone build creates its HTTP server internally and does not hand it out, so bowout cannot close it for you. With a [custom server](https://nextjs.org/docs/app/guides/custom-server) you have the server, and the Kubernetes recipe above applies. This comes from reading the Next.js source. It is not tested.
