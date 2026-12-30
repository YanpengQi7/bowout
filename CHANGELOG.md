# Changelog

## Next version

Fixed:

- An answer that was still being sent when the signal came could be cut off. `server.close()` does this in most Node.js versions ([nodejs/node#67915](https://github.com/nodejs/node/pull/67915)). bowout now prevents it.
- A request that was on its way on an idle keep-alive connection when the signal came could be cut off. Idle connections now get 0.1 seconds before they are closed.
- An HTTPS connection that was opened in advance and never used kept the server open before Node.js 26.4.

Added:

- [A comparison](docs/comparison.md) with close-with-grace, stoppable and terminus that CI runs, and a note on moving from stoppable.
- A recipe for Next.js standalone builds.

## 0.2.0 (December 30, 2026)

Fixed:

- **A large answer to a slow client could be cut off during the shutdown, and the step was still reported as finished.** 0.1.0 called `server.closeIdleConnections()` every 50 ms, and Node.js counts a connection as idle while the end of an answer is still being sent. bowout no longer calls it. A connection is now closed after its answer has been sent.
- A client that sent one request after another on the same connection kept the HTTP server open until the step ran out of time, and the healthy server was reported as stuck. bowout now sends `Connection: close` with the answers during the shutdown.
- A connection that a browser or proxy opened in advance and never used did the same. It is now dropped after half a second.
- An uncaught error during the shutdown ended the process and skipped the remaining steps. It is now reported, and the steps still run.
- Connections are now also closed after their last answer when a step does not return the server, as with `app.close()` in NestJS or `new Promise(r => server.close(r))`.

Added:

- `uncaught: true` starts the shutdown after an uncaught error. The log gets a new entry type, `"error"`.
- [Recipes](docs/recipes.md) for Express, Fastify, NestJS, WebSockets, BullMQ workers and Kubernetes.

## 0.1.0 (December 25, 2026)

First version.
