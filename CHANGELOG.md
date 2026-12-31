# Changelog

## 0.5.2 (December 31, 2026)

Fixed:

- In a Windows console, the report showed `Γ£ô` for `✓` and `Γ£ù` for `✗`, and other text outside ASCII, such as an error message in Chinese, was unreadable too.

Docs:

- The README says what works on Windows, and the tests now run there too.

## 0.5.1 (December 31, 2026)

Fixed:

- The end of an answer could be cut off during the shutdown, when the service had not read the whole body of the request. The connection was closed right after the answer, and the system then dropped what the client had not received yet. Before 0.5.0, this happened only to requests that arrived after the signal.
- 0.5.0 lost a request that a client sent during the shutdown on a connection that still waited for the answer to the one before (HTTP pipelining).
- The [recipe for HTTP/2](docs/recipes.md#http2) said that `() => server.close()` is enough on Node.js 24. It is not: `close()` of an HTTP/2 server returns nothing there, so bowout did not wait, and open requests were cut off. Return the server, as the code of the recipe does.

## 0.5.0 (December 31, 2026)

Added:

- A stuck step now also says which address it could not connect to, or which host name it was still looking up: `still trying to reach 10.0.0.5:5432`. Until now, the report named only connections that were already open, so it named nothing when a database could not be reached at all. Loggers get the list as `connecting`.
- A [recipe for `node:cluster`](docs/recipes.md#cluster). A platform signals only the primary, and when that ends, the open requests of its workers are cut off.

Fixed:

- A step that returned `Promise.allSettled([api.close(), admin.close()])` did not wait for its servers, and could cut off open requests.
- The report did not count clients of a server that listens on a Unix socket, for example behind nginx.
- In a worker of `node:cluster`, the report did not say that a step cut off requests because it did not wait for its server.
- A slow service could cut off requests and report its healthy server as stuck. A client that got its answer during the shutdown was not told to leave, and sent its next request on the same connection. If that one took longer than the time that was left, it was lost. Requests that are open when the server closes are now answered with `Connection: close`.
- The [recipe for Fastify](docs/recipes.md#fastify) answered a request that arrived just after the signal with a 503 error. If you copied it, add `return503OnClosing: false`.
- The `log` example in the README lost the reason of an error with pino and other JSON loggers. Use `logger.info(entry, line)`.

## 0.4.1 (December 31, 2026)

Fixed:

- `signals: ["SIGTERM", "SIGBREAK"]` ended a service at the start on Linux and macOS, since 0.3.0. SIGBREAK is Ctrl-Break on Windows, and `SIGINFO` and others also exist only on some systems. They are accepted everywhere again. A misspelled signal is still an error.
- The report of 0.4.0 counted an open WebSocket of `@fastify/websocket` as a request that did not get an answer. It also told a step that calls `server.closeAllConnections()` to wait for its server.
- The process stayed forever when a step failed with an error that throws when its message or its list of errors is read.

## 0.4.0 (December 31, 2026)

- The report says when requests are cut off because a step closed an HTTP server without waiting for it, as in `() => { server.close(); }`. Until now, every step had a ✓. The exit code is still 0. Loggers get an entry with the type `unanswered`.
- Fixed the [recipe for Next.js](docs/recipes.md#nextjs). It could cut off the first request, if that came before Next.js had run `instrumentation.js`. If you copied it, please copy it again. It needs version 0.3.0 or later.

## 0.3.0 (December 31, 2026)

Fixed:

- **The process could stay forever after the shutdown, until the platform killed it.** This happened when an `"exit"` listener threw, when `log` returned a promise that rejected, when `.exit()` got something that is not a number, as in `main().catch(app.exit)`, or when a step threw a value that cannot be turned into text.
- The rest of the report was lost when the pipe behind stderr was full, for example after the service logged a lot at once. bowout now waits up to one second for the reader.
- A failed step could be reported without a reason (`failed after 0s: `) when a connection to `localhost` was refused, and as only `fetch failed`. The report now adds the reasons behind the error.
- A step that returned several servers, as in `Promise.all([api.close(), admin.close()])`, was reported as finished at once, and the process left while requests were still open. bowout now waits for all of them.
- Wrong options were ignored without a word, and are now an error at the start: a `log` that is not a function, such as `log: logger` (nothing was printed), `signals: "SIGTERM"` or a misspelled signal (the steps never ran), and `.step(name, close, "2s")` or `bowout("20s")` (the limit was not used).
- A limit above 24 days was over at once. It is now an error.
- TypeScript refused `import { bowout } from "bowout"` in a CommonJS project (TS1479) with `"module": "node16"` or `"node18"`, and before TypeScript 5.8 also with `"nodenext"`, although `require()` works.
- TypeScript 6 and newer reported `Cannot find namespace 'NodeJS'` inside bowout when `types` in `tsconfig.json` did not list `node`.
- Under `node --watch` and nodemon, a single Ctrl-C ended the process before the steps had run. Both pass the signal on, although the terminal sent it to the service already. The same signal within 0.1 seconds now counts as one.

Added:

- `.exit()` accepts an error. It is printed, the steps run, and the exit code is 1.
- A [recipe for HTTP/2](docs/recipes.md#http2). On Node.js 22 an idle client keeps an HTTP/2 server open.

## 0.2.0 (December 30, 2026)

Fixed:

- **A large answer to a slow client could be cut off during the shutdown, and the step was still reported as finished.** 0.1.0 called `server.closeIdleConnections()` every 50 ms, and most Node.js versions count a connection as idle while the end of an answer is still being sent. bowout no longer does that. A connection is now closed after its answer has been sent.
- `server.close()` has the same problem at the moment it is called ([nodejs/node#67915](https://github.com/nodejs/node/pull/67915)). bowout now prevents it.
- A request that was on its way on an idle keep-alive connection when the signal came could be cut off. Idle connections now get 0.1 seconds before they are closed.
- A client that sent one request after another on the same connection kept the HTTP server open until the step ran out of time, and the healthy server was reported as stuck. bowout now sends `Connection: close` with the answers during the shutdown.
- A connection that a browser or proxy opened in advance and never used did the same. It is now dropped after about half a second.
- An uncaught error during the shutdown ended the process and skipped the remaining steps. It is now reported, and the steps still run.
- Connections are now also closed after their last answer when a step does not return the server, as with `app.close()` in NestJS or `new Promise(r => server.close(r))`.

Changed:

- A step may now use all the time that is left, except a tenth of the total for each step after it. In 0.1.0 every step got an equal share, so with three steps a healthy request was cut off after a third of the time. A stuck step now takes longer to be given up on. The total limit is the same.

Added:

- `uncaught: true` starts the shutdown after an uncaught error. The log gets a new entry type, `"error"`.
- [Recipes](docs/recipes.md) for Express, Fastify, NestJS, Next.js, WebSockets, BullMQ workers and Kubernetes. CI runs their code.
- [A comparison](docs/comparison.md) with close-with-grace, stoppable and terminus that CI runs, and a note on moving from stoppable.

## 0.1.0 (December 25, 2026)

First version.
