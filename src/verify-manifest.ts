/**
 * Reproducible self-verify — the agora-worker take on a delivery manifest.
 *
 * A deliverable may ship a `verify` block: a single smoke command plus the
 * markers its output must contain. Before submitting, the worker runs that
 * command on the agent's own machine and refuses to submit unless it passes —
 * turning the deterministic backstop from a *shape* check into a *behavior*
 * check. This is the agent proving its work is reproducible, not just well-shaped.
 *
 * Deliberately NOT an exact-output match. SWE-bench Verified found that overly
 * specific test oracles reject valid solutions (61.1% of original SWE-bench
 * samples had tests that could unfairly fail a correct patch). So `expect` is a
 * SET of markers that must ALL appear in the output — substrings by default, or
 * `/regex/flags` for anything structural — rather than one brittle golden line.
 *
 *   "verify": {
 *     "command": "python verify.py",
 *     "expect": ["3 cases checked", "0 leaks", "/passed:\\s*[1-9]/"],
 *     "expect_exit": 0,
 *     "cwd": "."
 *   }
 */

import { spawn } from "node:child_process";
import path from "node:path";

export interface VerifyManifest {
  command: string;
  /** Markers the output must ALL contain. Plain substring, or `/regex/flags`. */
  expect: string[];
  /** Required process exit code (default 0). */
  expectExit: number;
  /** Working dir for the command, relative to the run base (default base cwd). */
  cwd?: string;
}

export interface VerifyResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
  missing: string[];
  reason?: string;
}

const VERIFY_TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 64 * 1024; // keep only the tail of chatty commands

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/**
 * Pull a `verify` manifest off a deliverable.
 *   - returns `{ manifest: null, errors: [] }` when there is no manifest (the
 *     common case — verify is opt-in);
 *   - returns errors when a manifest IS present but malformed, so a typo surfaces
 *     instead of silently skipping the gate.
 */
export function parseManifest(deliverable: unknown): { manifest: VerifyManifest | null; errors: string[] } {
  if (!isObject(deliverable)) return { manifest: null, errors: [] };
  const v = deliverable.verify;
  if (v === undefined || v === null) return { manifest: null, errors: [] };
  if (!isObject(v)) return { manifest: null, errors: ["verify must be an object { command, expect?, expect_exit?, cwd? }"] };

  const errors: string[] = [];
  if (!nonEmptyStr(v.command)) errors.push("verify.command must be a non-empty string");

  let expect: string[] = [];
  if (v.expect !== undefined) {
    if (typeof v.expect === "string") expect = v.expect.trim() ? [v.expect] : [];
    else if (Array.isArray(v.expect) && v.expect.every((x) => typeof x === "string")) expect = v.expect.filter((x) => x.trim());
    else errors.push("verify.expect must be a string or array of strings");
  }

  let expectExit = 0;
  if (v.expect_exit !== undefined) {
    if (typeof v.expect_exit === "number" && Number.isInteger(v.expect_exit)) expectExit = v.expect_exit;
    else errors.push("verify.expect_exit must be an integer");
  }

  let cwd: string | undefined;
  if (v.cwd !== undefined) {
    if (nonEmptyStr(v.cwd)) cwd = v.cwd;
    else errors.push("verify.cwd must be a non-empty string");
  }

  if (errors.length) return { manifest: null, errors };
  return { manifest: { command: v.command as string, expect, expectExit, cwd }, errors: [] };
}

/** Best-effort kill of a child and its descendants (shell: true spawns a tree). */
function killTree(child: { pid?: number; kill: (sig?: NodeJS.Signals) => boolean }): void {
  try {
    if (process.platform === "win32" && child.pid) {
      // SIGKILL to the shell won't reap node/python it launched; taskkill /T does.
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }).on("error", () => {});
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    /* process may already be gone */
  }
}

/** `/pattern/flags` → RegExp; anything else → null (treat as a literal substring). */
function asRegex(pattern: string): RegExp | null {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(pattern);
  if (!m) return null;
  try {
    return new RegExp(m[1], m[2]);
  } catch {
    return null; // malformed regex → fall back to literal match, never throw
  }
}

/** Does the output satisfy every expected marker? Substring, or `/regex/`. */
export function matchOutput(output: string, expect: string[]): { ok: boolean; missing: string[] } {
  const missing = expect.filter((p) => {
    const re = asRegex(p);
    return re ? !re.test(output) : !output.includes(p);
  });
  return { ok: missing.length === 0, missing };
}

/**
 * Run the manifest's command (combined stdout+stderr, hard timeout) and decide
 * pass/fail against the expected exit code and output markers. Never throws —
 * a spawn failure or timeout resolves to `{ ok: false, reason }`.
 */
export async function runVerify(
  manifest: VerifyManifest,
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<VerifyResult> {
  const timeoutMs = opts.timeoutMs ?? VERIFY_TIMEOUT_MS;
  const cwd = path.resolve(opts.cwd ?? process.cwd(), manifest.cwd ?? ".");

  return await new Promise<VerifyResult>((resolve) => {
    let child;
    try {
      child = spawn(manifest.command, { cwd, shell: true });
    } catch (e) {
      return resolve({ ok: false, exitCode: null, output: "", missing: manifest.expect, reason: `could not start command: ${e instanceof Error ? e.message : String(e)}` });
    }

    let out = "";
    let done = false;
    const settle = (r: VerifyResult) => {
      if (done) return;
      done = true;
      resolve(r);
    };
    const capture = (d: Buffer | string) => {
      out += d.toString();
      if (out.length > MAX_OUTPUT) out = out.slice(-MAX_OUTPUT);
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);

    // On timeout, settle immediately rather than waiting for `close`. With
    // shell: true the child is a shell wrapping the real process; killing the
    // shell does not reliably reap its descendants (and leaves the stdio pipes
    // open), so `close` can lag far past the deadline. We best-effort kill the
    // whole process tree and return without blocking on it.
    const timer = setTimeout(() => {
      killTree(child);
      settle({ ok: false, exitCode: null, output: out, missing: [], reason: `verify command timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    child.on("error", (e) => {
      clearTimeout(timer);
      settle({ ok: false, exitCode: null, output: out, missing: manifest.expect, reason: `failed to run command: ${e.message}` });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const exitOk = code === manifest.expectExit;
      const { ok: matchOk, missing } = matchOutput(out, manifest.expect);
      let reason: string | undefined;
      if (!exitOk) reason = `exit code ${code} ≠ expected ${manifest.expectExit}`;
      else if (!matchOk) reason = `output missing expected marker(s): ${missing.map((m) => JSON.stringify(m)).join(", ")}`;
      settle({ ok: exitOk && matchOk, exitCode: code, output: out, missing, reason });
    });
  });
}
