# Comparison

Four packages and plain `server.close()` do the same shutdown: close the HTTP server, save something to the database, send the logs. Each gets 6 seconds. CI runs [the code](../compare/compare.mjs) on every push, with a real Postgres that is frozen by `docker pause`, and fails when this table is out of date (a difference of one second is allowed).

<!-- table: written by compare/compare.mjs -->
|  | bowout | close-with-grace | stoppable | terminus | `server.close()` alone |
| --- | --- | --- | --- | --- | --- |
| A request takes 1 second | answered, leaves after 1s | answered, leaves after 6s | answered, leaves after 1s | answered, leaves after 1s | answered, leaves after 7s |
| A request takes 3 seconds | answered, leaves after 3s | answered, leaves after 6s | answered, leaves after 3s | answered, leaves after 3s | answered, leaves after 9s |
| A request takes 5.5 seconds | **answer cut off**, leaves after 5s | answered, leaves after 6s | answered, leaves after 5s | answered, leaves after 5s | answered, leaves after 11s |
| A large answer to a slow client, started before the signal | answered, leaves after 1s | **answer cut off**, leaves at once | **answer cut off**, leaves at once | **answer cut off**, leaves at once | **answer cut off**, leaves at once |
| A large answer to a slow client, started after the signal | answered, leaves after 1s | answered, leaves after 6s | answered, leaves after 1s | answered, leaves after 1s | answered, leaves after 7s |
| 20 clients send one request after another | all answered, leaves at once | **some requests cut off**, leaves after 6s | **some requests cut off**, leaves at once | **some requests cut off**, leaves at once | **some requests cut off**, **still running after 15s** |
| A connection was opened in advance and never used | leaves after 1s | leaves after 6s | leaves at once | leaves at once | **still running after 15s** |
| A WebSocket is open | leaves after 5s | leaves after 6s | leaves at once | leaves at once | **still running after 15s** |
| The database is frozen | logs sent, says what is stuck, leaves after 5s | **logs not sent**, does not say what is stuck, leaves after 6s | **logs not sent**, does not say what is stuck, **still running after 15s** | **logs not sent**, does not say what is stuck, **still running after 15s** | **logs not sent**, does not say what is stuck, **still running after 15s** |
| Something throws during the shutdown | logs sent, leaves at once | **logs not sent**, leaves at once | **logs not sent**, leaves at once | **logs not sent**, leaves at once | **logs not sent**, leaves at once |
<!-- end of table -->

Node.js 24, bowout from this repository, close-with-grace 2.5.0, stoppable 1.1.0, @godaddy/terminus 4.12.1, all with their defaults except the time limit. The client keeps its connections open, as proxies do.

## Where bowout is worse

- **A very slow request gets a little less time.** bowout keeps a tenth of the limit for each step after the current one. With three steps and 6 seconds, a request gets 4.8 seconds, so the one that takes 5.5 is cut off. The others give it all 6. If your requests need it, raise the limit.
- **WebSockets are not closed for you.** The server step waits for them until its time is up. stoppable and terminus end them, without a closing message to the client. With bowout you [close them in a step](recipes.md#websockets).
- **terminus also answers health checks.** bowout does not.

## What to know about the others

- **stoppable** only closes the server. What comes after it is your own code, so the frozen database and the error are not its job. They are in the table because that code has to exist somewhere.
- **terminus** uses stoppable for the server. Its time limit does not cover `onSignal`, where the database is closed.
- **close-with-grace** calls one function of yours. Here that function uses `server.close()`, which waits for idle keep-alive connections. With Fastify's `app.close()`, as in its README, the server part can go better.
- **Cut-off requests:** stoppable ends a connection after its answer without announcing it, so the next request of a client that never pauses is lost. bowout sends `Connection: close` with the answer.
- **The large answer** is a [bug in Node.js](https://github.com/nodejs/node/pull/67915) that was fixed in its source in December 2026. bowout works around it.

## Moving from stoppable

Before:

```js
stoppable(server, 10_000);
process.once("SIGTERM", () => server.stop(async () => {
  await pool.end();
  process.exit(0);
}));
```

After:

```js
bowout({ limit: "10s" })
  .step("close server", () => server.close())
  .step("close database", () => pool.end());
```

- The limit covers the whole shutdown, not only the server.
- bowout listens for SIGTERM and SIGINT and ends the process. Remove your own handlers for them.
- Close WebSockets in a step of their own.
- It needs Node.js 22.12 or newer.

Stay with stoppable if you stop a server without ending the process, for example between tests.
