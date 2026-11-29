import { describe, expect, it } from "bun:test";
import { claudeJsonMain } from "../src/claude-json";
import type { Runner } from "../src/run";

const request = JSON.stringify({ sourcePolicy: "cloud", messages: [{ role: "system", content: "SYS" }, { role: "user", content: "USER" }] });
const run = (stdout: string, code = 0): Runner => async () => ({ code, stdout, stderr: "boom\n" });

describe("claudeJsonMain", () => {
  it("runs claude with tools off and prints one JSON object", async () => {
    let seen: { argv: string[]; stdin?: string } | undefined;
    const r = await claudeJsonMain({ model: "haiku", claude: "claude", stdin: request, run: async (argv, stdin) => { seen = { argv, stdin }; return { code: 0, stdout: '```json\n{"a":1}\n```', stderr: "" }; } });
    expect(r).toEqual({ code: 0, stdout: '{"a":1}\n', stderr: "" });
    expect(seen?.argv.slice(0, 3)).toEqual(["claude", "--tools", ""]);
    expect(seen?.argv).toContain("SYS");
    expect(seen?.stdin).toBe("USER");
  });
  it("reports a missing claude on one stderr line", async () => {
    const r = await claudeJsonMain({ model: "haiku", claude: "claude", stdin: request, run: async () => { throw new Error("ENOENT"); } });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toContain("Claude Code is not installed");
  });
  it("prints nothing when claude's answer is not JSON", async () => {
    const r = await claudeJsonMain({ model: "haiku", claude: "claude", stdin: request, run: run('sure! {"a":1}') });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
  });
  it("fails on a non-zero claude exit and on a bad request", async () => {
    expect((await claudeJsonMain({ model: "haiku", claude: "claude", stdin: request, run: run("{}", 2) })).code).toBe(1);
    expect((await claudeJsonMain({ model: "haiku", claude: "claude", stdin: "{}", run: run("{}") })).code).toBe(1);
  });
});
