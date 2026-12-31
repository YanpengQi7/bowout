/// <reference types="node" />

/** Milliseconds, or text such as "500ms", "20s" or "1m". */
export type Limit = number | `${number}ms` | `${number}s` | `${number}m`;

export type Entry =
  | { type: "start"; reason: string; limitMs: number }
  | {
      type: "step";
      step: string;
      status: "done" | "failed" | "stuck";
      ms: number;
      limitMs: number;
      /** Set when the status is "failed". */
      error?: unknown;
      /** Set when the status is "stuck": addresses the process is still connected to. */
      connections?: string[];
      /** Set when the status is "stuck": addresses the process is still trying to connect to, or host names it is still looking up. */
      connecting?: string[];
      /** Set when the status is "stuck": how many clients are still connected to this process. */
      clients?: number;
    }
  /** An error that nothing caught, or that was given to `exit()`. The shutdown goes on. */
  | { type: "error"; error: unknown }
  /** A step closed an HTTP server without waiting for it, and the process leaves before these requests are answered. */
  | { type: "unanswered"; step: string; requests: number }
  | { type: "end"; ms: number; unfinished: number; exitCode: number }
  | { type: "forced"; signal: NodeJS.Signals };

export interface Options {
  /** Time for all steps together. Default: "8s", because `docker stop` kills the process after 10 seconds. */
  limit?: Limit;
  /** Signals that start the shutdown. Default: SIGTERM and SIGINT. A second signal exits at once. */
  signals?: NodeJS.Signals[];
  /**
   * Also start the shutdown when an error is not caught, instead of ending the process at once. Default: false.
   * An uncaught error during the shutdown is always reported, and the remaining steps still run.
   */
  uncaught?: boolean;
  /** Receives every report line and the same facts as data. Default: writes the line to stderr. `false` turns it off. */
  log?: ((line: string, entry: Entry) => void) | false;
}

export interface StepOptions {
  /** Time for this step. Default: the time that is left, except a tenth of the total for each step after it. */
  limit?: Limit;
}

export interface Bowout {
  /**
   * Adds a step. Steps run one after another, in the order they were added.
   * A step is finished when the returned promise settles. If it returns a `net`, `http` or `https` server,
   * or a list of them, it is finished when they have closed.
   */
  step(name: string, close: (context: { signal: AbortSignal }) => unknown, options?: StepOptions): Bowout;
  /** Starts the shutdown from your own code. An `Error` instead of a code is reported, and the exit code is then 1. */
  exit(code?: number | Error, reason?: string): Promise<never>;
}

export function bowout(options?: Options): Bowout;
