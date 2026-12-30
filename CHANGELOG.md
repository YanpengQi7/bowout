# Changelog

## 0.2.0 (not on npm yet)

Fixed:

- A client that sent one request after another on the same connection kept the HTTP server open until the step ran out of time, and the healthy server was reported as stuck. bowout now sends `Connection: close` with the answers during the shutdown.
- A connection that a browser or proxy opened in advance and never used did the same. It is now dropped after half a second.
- An uncaught error during the shutdown ended the process and skipped the remaining steps. It is now reported, and the steps still run.
- Idle connections are now also dropped when a step does not return the server, as with `app.close()` in NestJS or `new Promise(r => server.close(r))`.

Added:

- `uncaught: true` starts the shutdown after an uncaught error. The log gets a new entry type, `"error"`.
- [Recipes](docs/recipes.md) for Express, Fastify, NestJS, WebSockets, BullMQ workers and Kubernetes.

## 0.1.0 (December 25, 2026)

First version.
