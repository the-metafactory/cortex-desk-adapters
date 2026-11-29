import { claudeArgv } from "./routed-parse";
import { readDeskMessages } from "./desk-messages";
import { lastLine, type Runner } from "./run";

export type ClaudeJsonResult = { code: number; stdout: string; stderr: string };

const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/;

function readObject(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  const body = fenced.exec(trimmed)?.[1] ?? trimmed;
  const value: unknown = JSON.parse(body);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not a JSON object");
  return Object.fromEntries(Object.entries(value));
}

export async function claudeJsonMain(args: { model: string; claude: string; stdin: string; run: Runner }): Promise<ClaudeJsonResult> {
  const fail = (message: string): ClaudeJsonResult => ({ code: 1, stdout: "", stderr: `desk-claude-json: ${message}\n` });
  let messages;
  try { messages = readDeskMessages(JSON.parse(args.stdin)); } catch (error) { return fail(error instanceof Error ? error.message : "invalid request"); }
  let out;
  try {
    out = await args.run(claudeArgv(args.claude, args.model, messages.system, "text"), messages.user);
  } catch {
    return fail("Claude Code is not installed (claude was not found on PATH)");
  }
  if (out.code !== 0) return fail(`claude exited ${out.code}: ${lastLine(out.stderr)}`);
  try {
    return { code: 0, stdout: `${JSON.stringify(readObject(out.stdout))}\n`, stderr: "" };
  } catch {
    return fail("claude did not print a JSON object");
  }
}
