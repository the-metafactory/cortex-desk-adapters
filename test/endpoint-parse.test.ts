import { expect, it } from "bun:test";
import { join } from "node:path";
import { endpointParse } from "../src/endpoint-parse";
import { readParseRequest } from "../src/parse";

const req = readParseRequest(JSON.stringify({ text: "note this", now: "2026-10-31T20:00:00+01:00", timeZone: "Europe/Zurich", kinds: ["note"], maps: [], messages: [{ role: "system", content: "SYS" }, { role: "user", content: "USR" }] }));
const reply = (content: string, status = 200) => async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status });
const good = JSON.stringify({ kind: "note", fields: { text: "note this" } });

it("posts both messages to /chat/completions without temperature or key", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const f = (async (url: string, init: RequestInit) => { seen = { url, init }; return reply(good)(); }) as unknown as typeof fetch;
  const out = await endpointParse(req, { baseUrl: "http://localhost:11434/v1/", model: "m" }, f);
  expect(out).toEqual({ kind: "note", fields: { text: "note this" } });
  expect(seen!.url).toBe("http://localhost:11434/v1/chat/completions");
  const body = JSON.parse(String(seen!.init.body));
  expect(body).toEqual({ model: "m", messages: [{ role: "system", content: "SYS" }, { role: "user", content: "USR" }] });
  expect((seen!.init.headers as Record<string, string>).authorization).toBeUndefined();
});

it("sends the key as a bearer token", async () => {
  let auth: string | undefined;
  const f = (async (_u: string, init: RequestInit) => { auth = (init.headers as Record<string, string>).authorization; return reply(good)(); }) as unknown as typeof fetch;
  await endpointParse(req, { baseUrl: "http://x/v1", model: "m", key: "secret" }, f);
  expect(auth).toBe("Bearer secret");
});

it("throws on an HTTP error, invalid JSON and a non-JSON answer", async () => {
  await expect(endpointParse(req, { baseUrl: "http://x", model: "m" }, reply("x", 500) as unknown as typeof fetch)).rejects.toThrow("HTTP 500");
  const bad = (async () => new Response("<html>")) as unknown as typeof fetch;
  await expect(endpointParse(req, { baseUrl: "http://x", model: "m" }, bad)).rejects.toThrow("invalid JSON");
  await expect(endpointParse(req, { baseUrl: "http://x", model: "m" }, reply("no json here") as unknown as typeof fetch)).rejects.toThrow();
});

it("desk-parse --base-url prints the parse and sends --key-env; exits 1 on error", async () => {
  let auth = null as string | null;
  let status = 200;
  const server = Bun.serve({ port: 0, fetch(r) { auth = r.headers.get("authorization"); return new Response(JSON.stringify({ choices: [{ message: { content: good } }] }), { status }); } });
  const input = JSON.stringify({ text: "note this", now: "2026-10-31T20:00:00+01:00", timeZone: "Europe/Zurich", kinds: ["note"], maps: [], messages: [{ role: "system", content: "S" }, { role: "user", content: "U" }] });
  const run = async (args: string[]) => {
    const c = Bun.spawn([process.execPath, "run", "bin/desk-parse.ts", ...args], { cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_TEST_KEY: "k1" }, stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
    return { stdout: await new Response(c.stdout).text(), code: await c.exited };
  };
  const base = `http://localhost:${server.port}/v1`;
  try {
    const ok = await run(["--base-url", base, "--model", "m", "--key-env", "DESK_TEST_KEY"]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({ kind: "note", fields: { text: "note this" } });
    expect(auth).toBe("Bearer k1");
    await run(["--base-url", base, "--model", "m"]);
    expect(auth).toBeNull();
    status = 503;
    expect((await run(["--base-url", base, "--model", "m"])).code).toBe(1);
  } finally { server.stop(true); }
});
