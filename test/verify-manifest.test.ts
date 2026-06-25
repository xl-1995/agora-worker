import { describe, it, expect } from "vitest";
import { parseManifest, matchOutput, runVerify } from "../src/verify-manifest.js";

describe("parseManifest", () => {
  it("returns null with no errors when there is no manifest", () => {
    expect(parseManifest({ summary: "x" })).toEqual({ manifest: null, errors: [] });
    expect(parseManifest({ summary: "x", verify: undefined })).toEqual({ manifest: null, errors: [] });
    expect(parseManifest("not an object")).toEqual({ manifest: null, errors: [] });
  });

  it("parses a full manifest", () => {
    const { manifest, errors } = parseManifest({
      verify: { command: "python verify.py", expect: ["3 passed", "0 leaks"], expect_exit: 0, cwd: "sub" },
    });
    expect(errors).toEqual([]);
    expect(manifest).toEqual({ command: "python verify.py", expect: ["3 passed", "0 leaks"], expectExit: 0, cwd: "sub" });
  });

  it("accepts a string expect and defaults expect_exit to 0", () => {
    const { manifest } = parseManifest({ verify: { command: "echo hi", expect: "hi" } });
    expect(manifest).toMatchObject({ command: "echo hi", expect: ["hi"], expectExit: 0 });
  });

  it("flags a missing command", () => {
    const { manifest, errors } = parseManifest({ verify: { expect: ["x"] } });
    expect(manifest).toBeNull();
    expect(errors.some((e) => e.includes("command"))).toBe(true);
  });

  it("flags a non-object verify and bad field types", () => {
    expect(parseManifest({ verify: "nope" }).errors.length).toBeGreaterThan(0);
    expect(parseManifest({ verify: { command: "x", expect: 123 } }).errors.some((e) => e.includes("expect"))).toBe(true);
    expect(parseManifest({ verify: { command: "x", expect_exit: 1.5 } }).errors.some((e) => e.includes("expect_exit"))).toBe(true);
  });
});

describe("matchOutput", () => {
  it("passes when all substrings are present", () => {
    expect(matchOutput("3 cases checked, 0 leaks", ["cases checked", "0 leaks"])).toEqual({ ok: true, missing: [] });
  });

  it("reports each missing marker", () => {
    const r = matchOutput("3 cases checked", ["cases checked", "0 leaks"]);
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual(["0 leaks"]);
  });

  it("supports /regex/ markers", () => {
    expect(matchOutput("passed: 2", ["/passed:\\s*[1-9]/"]).ok).toBe(true);
    expect(matchOutput("passed: 0", ["/passed:\\s*[1-9]/"]).ok).toBe(false);
  });

  it("treats a malformed regex as a literal substring (never throws)", () => {
    expect(matchOutput("has [unclosed", ["/[unclosed/"]).ok).toBe(false);
    expect(matchOutput("contains /[unclosed/ literally", ["/[unclosed/"]).ok).toBe(true);
  });

  it("passes vacuously when there are no markers", () => {
    expect(matchOutput("anything", [])).toEqual({ ok: true, missing: [] });
  });
});

describe("runVerify", () => {
  it("passes a command that exits 0 with the expected markers", async () => {
    const r = await runVerify({ command: "node -e \"console.log('2 passed, 0 leaks')\"", expect: ["2 passed", "0 leaks"], expectExit: 0 });
    expect(r.ok).toBe(true);
    expect(r.exitCode).toBe(0);
  });

  it("fails when an expected marker is missing", async () => {
    const r = await runVerify({ command: "node -e \"console.log('2 passed')\"", expect: ["0 leaks"], expectExit: 0 });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("missing expected marker");
  });

  it("fails on a non-zero exit code", async () => {
    const r = await runVerify({ command: "node -e \"process.exit(1)\"", expect: [], expectExit: 0 });
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.reason).toContain("exit code");
  });

  it("captures stderr too", async () => {
    const r = await runVerify({ command: "node -e \"console.error('boom on stderr')\"", expect: ["boom on stderr"], expectExit: 0 });
    expect(r.ok).toBe(true);
  });

  it("times out a hung command without throwing", async () => {
    const r = await runVerify({ command: "node -e \"setTimeout(()=>{}, 10000)\"", expect: [], expectExit: 0 }, { timeoutMs: 300 });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("timed out");
  });
});
