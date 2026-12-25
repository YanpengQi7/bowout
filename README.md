# bowout

**Your service gets the signal to shut down. The database stops answering. Now what?**

`bowout` closes a Node.js service step by step. A stuck step cannot hold up the others, the process always leaves on time, and the log says which step got stuck and what it was connected to.

```js
import { bowout } from "bowout";

bowout({ limit: "8s" })
  .step("stop taking requests", () => server.close())
  .step("finish running jobs", () => worker.close())
  .step("close the database", () => db.end());
```

```
bowout: SIGTERM, closing 3 steps in at most 8s
  ✓ stop taking requests  0s
  ✓ finish running jobs   1.2s
  ✗ close the database    stuck, gave up after 6.8s
    still connected to 127.0.0.1:64704
bowout: exiting after 8s, 1 step did not finish
```

<sub>Real output of <code>node examples/frozen-database.mjs</code>.</sub>

Not on npm yet. No dependencies. Types included. Node.js 22.12 or newer, with `import` or `require()`.

## Why

A database that is down refuses connections, and most code handles that. A database that is frozen keeps the connection open and never answers, so `await db.end()` waits forever. The process stays until the platform kills it, and nothing in the log says why.

The same problem in projects that many people run:

| Project | What hangs | Status |
| --- | --- | --- |
| new-api (Go) | Shutdown, while saving usage data to a silent database | [#8798](https://github.com/QuantumNous/new-api/issues/8798), confirmed and fixed |
| n8n | Shutdown, until n8n's own timeout, when Postgres goes silent | [#48549](https://github.com/n8n-io/n8n/issues/48549), fix proposed |
| BullMQ | `Queue.close()` and `Worker.close()`, when Redis goes silent | [#5399](https://github.com/taskforcesh/bullmq/issues/5399), fix proposed |
| pg-boss | `stop()`, when Postgres goes silent | [#1084](https://github.com/timgit/pg-boss/pull/1084), fix proposed |

I reported these. The projects do not use bowout.

## How it works

- **Steps run in order.** A step is finished when its promise settles. A step that returns an `http`, `https` or `net` server is finished when the server has closed.
- **Time is shared.** Each step gets an equal share of the time that is left. What a quick step does not use goes to the steps after it.
- **A failed or stuck step is reported, and the next one still runs.** The exit code is 0 when every step finished, and 1 when one did not.
- **Idle keep-alive connections are dropped** while an HTTP server closes. Otherwise a client that just got its answer can keep the server open for several more seconds.
- **A second signal exits at once,** so pressing Ctrl-C twice works.

## Options

```js
bowout({
  limit: "8s",                       // for all steps together
  signals: ["SIGTERM", "SIGINT"],
  log: (line, entry) => logger.info(entry), // or false
});
```

The default limit is 8 seconds because `docker stop` kills the process after 10. Kubernetes waits 30 seconds by default, so you can use more there. Keep it below what your platform allows.

`.step(name, close, { limit: "2s" })` sets a limit for one step. `close` receives `{ signal }`, an `AbortSignal` that fires when the step runs out of time.

`.exit(code, reason)` starts the same shutdown from your own code.

## Limits

- Code that blocks the event loop, such as an endless `while` loop, also blocks bowout. Only the platform can stop that.
- It does not handle crashes. An uncaught error still ends the process immediately.
- A step that is given up on may leave work unfinished. The report tells you which one, not what was lost.
- The addresses in the report come from an internal Node.js function. If Node.js removes it, that line disappears and the rest keeps working.

## Compared with

| | bowout | [close-with-grace](https://github.com/mcollina/close-with-grace) 2.5 | [stoppable](https://github.com/hunterloftis/stoppable) 1.1 |
| --- | --- | --- | --- |
| Closes | Any number of named steps | One function you write | An HTTP server |
| Total time limit | Yes, 8s by default | Yes, 10s by default | For the server only, none by default |
| After a stuck step | Runs the next one | Exits | Not covered |
| Says what got stuck | Step and open connections | No, only that time ran out | No |
| Closes after an uncaught error | No | Yes | No |

If one function and one limit are enough for you, close-with-grace is a good choice.

## License

MIT
