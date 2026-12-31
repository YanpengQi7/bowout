# bowout

**Your service gets the signal to shut down. The database stops answering. Now what?**

`bowout` closes a Node.js service step by step. A stuck step cannot hold up the others, the process leaves on time, and the log says which step got stuck and what it was connected to.

```sh
npm install bowout
```

[![Two shops at closing time. The one without a time limit was killed after 30 seconds and says nothing. The one with bowout closed after 8 seconds and printed which step was stuck.](https://yanpengqi7.github.io/bowout/preview.svg)](https://yanpengqi7.github.io/bowout/)

<sub>A simulation. <a href="https://yanpengqi7.github.io/bowout/">Try it in your browser</a>.</sub>

```js
import { bowout } from "bowout";

bowout({ limit: "4s" })
  .step("stop taking requests", () => server.close())
  .step("save usage", () => pool.query("INSERT INTO usage VALUES (1)"))
  .step("close Postgres", () => pool.end())
  .step("close Redis", () => redis.quit())
  .step("send logs", () => logger.flush());
```

This is what it prints when a real Postgres is frozen:

```
bowout: SIGTERM, closing 5 steps in at most 4s
  ✓ stop taking requests  0s
  ✗ save usage            stuck, gave up after 2.8s
    still connected to 127.0.0.1:32768, 127.0.0.1:32769
  ✗ close Postgres        stuck, gave up after 0.4s
    still connected to 127.0.0.1:32768, 127.0.0.1:32769
  ✓ close Redis           0s
  ✓ send logs             0s
bowout: exiting after 3.2s, 2 steps did not finish
```

With plain `await`s instead, the same service was still waiting after 15 seconds and never sent its logs. Both runs are [tests](https://github.com/YanpengQi7/bowout/blob/main/test/services/services.test.mjs) that run on every push.

To see it without Docker or a database, run the example against a stand-in that never answers. It takes 8 seconds:

```sh
git clone https://github.com/YanpengQi7/bowout && node bowout/examples/frozen-database.mjs
```

No dependencies. Types included. Node.js 22.12 or newer, with `import` or `require()`.

Versions before 0.4.1 can stay forever after the shutdown, and those before 0.5.1 can cut off open requests or the end of an answer. Use 0.5.1 or later ([changelog](https://github.com/YanpengQi7/bowout/blob/main/CHANGELOG.md)).

[Recipes](https://github.com/YanpengQi7/bowout/blob/main/docs/recipes.md) for Express, Fastify, NestJS, Next.js, WebSockets, BullMQ workers, `node:cluster` and Kubernetes. CI runs their code.

## Why

A database that is down refuses connections, and most code handles that. A database that is frozen keeps the connection open and never answers, so the last write before exit, or `redis.quit()`, has nothing to end its wait. The process stays until the platform kills it, and nothing in the log says why.

The same problem in projects that many people run:

| Project | What hangs | Status |
| --- | --- | --- |
| new-api (Go) | Shutdown, while saving usage data to a silent database | [#8798](https://github.com/QuantumNous/new-api/issues/8798), confirmed and fixed |
| n8n | Shutdown, until n8n's own timeout, when Postgres goes silent | [#48549](https://github.com/n8n-io/n8n/issues/48549), fix proposed |
| BullMQ | `Queue.close()` and `Worker.close()`, when Redis goes silent | [#5399](https://github.com/taskforcesh/bullmq/issues/5399), fix proposed |
| pg-boss | `stop()`, when Postgres goes silent | [#1084](https://github.com/timgit/pg-boss/pull/1084), fix merged on December 29, 2026 |

I reported these. The projects do not use bowout.

## How it works

- **Steps run in order.** A step is finished when its promise settles. A step that returns an `http`, `https` or `net` server, or a list of them, is finished when they have closed. A step that returns nothing is finished at once, so write `() => server.close()`, not `() => { server.close(); }`. If that cuts off a request, the report says so and names the step.
- **A step may use all the time that is left, except a tenth of the total for each step after it.** So a slow request has time to finish, and a stuck step cannot take the turn of the others. With more than ten steps, each gets an equal share.
- **A failed or stuck step is reported, and the next one still runs.** The exit code is 0 when every step finished, and 1 when one did not.
- **Open requests are answered, then their connections are closed** while an HTTP server closes. With `server.close()` alone, a keep-alive connection can stay open long after its last answer, and so can one that a browser or proxy opened in advance.
- **An uncaught error during the shutdown is reported, and the remaining steps still run.** The exit code is then 1.
- **A second signal exits at once,** so pressing Ctrl-C twice works. The same signal within 0.1 seconds counts as one, because `node --watch` and nodemon pass on a Ctrl-C that your service got already.

## Options

```js
bowout({
  limit: "8s",                       // for all steps together
  signals: ["SIGTERM", "SIGINT"],
  uncaught: false,                   // true: also shut down after an uncaught error
  log: (line, entry) => logger.info(entry, line), // or false
});
```

This `log` is for pino. Pass the `line` too: a JSON logger writes the error in `entry` as `{}`, and the reason is then only in the line.

The default limit is 8 seconds because `docker stop` kills the process after 10. Kubernetes waits 30 seconds by default, so you can use more there. Keep it below what your platform allows.

`.step(name, close, { limit: "2s" })` sets a limit for one step. A long one can use up the time that is kept for later steps. `close` receives `{ signal }`, an `AbortSignal` that fires when the step runs out of time.

`.exit(code, reason)` starts the same shutdown from your own code. It also takes an error, as in `main().catch(app.exit)`: the error is printed and the exit code is 1.

## Limits

- The signal must reach Node.js. In a container, start it with `CMD ["node", "server.js"]`. With `npm start` or a shell in between, it may never arrive ([details](https://github.com/YanpengQi7/bowout/blob/main/docs/recipes.md#kubernetes)).
- On Windows, Ctrl-C works as elsewhere, but no program can ask another one to shut down with a signal: `child.kill()` and `process.kill()` end it at once, without any step. Send the service a message instead, and call `app.exit()` when it arrives. Ctrl-Break needs `"SIGBREAK"` in `signals`, and closing the console window needs `"SIGHUP"`. After that Windows ends the process within about 5 seconds, so use a `limit` below that.
- Code that blocks the event loop, such as an endless `while` loop, also blocks bowout. Only the platform can stop that.
- An uncaught error before the shutdown still ends the process at once, unless you set `uncaught: true`. A crash of Node.js itself, such as running out of memory, always does.
- WebSocket connections, event streams (SSE), and on Node.js 22 also HTTP/2 connections, stay open until you close them. The [recipes](https://github.com/YanpengQi7/bowout/blob/main/docs/recipes.md#websockets) show how.
- A step that is given up on may leave work unfinished. The report tells you which one, not what was lost.
- The report lists every open connection, not only the one that is stuck. It cannot name a database that is connected through a Unix socket.
- The addresses, and the care for unused connections and unfinished answers, rely on internals of Node.js. If Node.js removes them, bowout still runs your steps on time, but without these.

## Compared with

| | bowout | [close-with-grace](https://github.com/mcollina/close-with-grace) 2.5 | [stoppable](https://github.com/hunterloftis/stoppable) 1.1 |
| --- | --- | --- | --- |
| Closes | Any number of named steps | One function you write | An HTTP server |
| Total time limit | Yes, 8s by default | Yes, 10s by default | For the server only, none by default |
| After a stuck step | Runs the next one | Exits | Not covered |
| Says what got stuck | Step and open connections | No, only that time ran out | No |
| Closes after an uncaught error | With `uncaught: true` | Yes | No |
| Uncaught error during the shutdown | Reports it, runs the remaining steps | Exits | Not covered |

If one function and one limit are enough for you, close-with-grace is a good choice.

[The comparison](https://github.com/YanpengQi7/bowout/blob/main/docs/comparison.md) runs these and terminus on ten cases, including two where bowout does worse. It also has a note on moving from stoppable.

## Related

All of these are about one problem: a dependency that hangs without disconnecting.

- [outage-proof](https://github.com/YanpengQi7/outage-proof) checks whether your Node.js app can shut down while a service is silent, and breaks its services in other ways too.
- [inference-outage-lab](https://github.com/YanpengQi7/inference-outage-lab) measures what users see when an LLM server hangs.
- [flake8-tmo](https://github.com/YanpengQi7/flake8-tmo) finds Python clients that would wait forever.

## License

MIT
