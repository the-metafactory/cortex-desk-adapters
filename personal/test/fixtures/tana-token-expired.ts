/** A command that asks for a Tana token whose refresh the server refuses; tana-oauth.test.ts checks its exit and stderr. */
import { join } from "node:path";
import { accessToken, lockPath, runTana, TANA_MCP_URL } from "../../src/tana-oauth";

const stored = JSON.stringify({ clientId: "client-1", tokenEndpoint: "https://auth.test/oauth/token", resource: TANA_MCP_URL, refreshToken: "rt-0" });

await runTana(async () => {
  await accessToken({
    fetch: async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    store: { get: async () => stored, set: async () => {} },
    now: Date.now,
    lockDir: lockPath(process.env),
    sleep: (ms) => Bun.sleep(ms),
  });
  return "unreachable";
});
