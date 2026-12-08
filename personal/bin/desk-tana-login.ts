#!/usr/bin/env bun
/**
 * desk-tana-login: signs the principal in to Tana's hosted MCP server once (OAuth 2.1, S256 PKCE, loopback redirect)
 * and keeps the refresh token in the macOS Keychain (service cortex-desk-adapters.tana). Prints only "Signed in to Tana.".
 * Usage: desk-tana-login   (run it in the logged-in session of the host that runs Cortex)
 */
import { keychainStore, login, runTana } from "../src/tana-oauth";

await runTana(() =>
  login({
    fetch: (url, init) => fetch(url, init),
    store: keychainStore(),
    now: Date.now,
    openBrowser: (url) => {
      const opened = Bun.spawnSync(["open", url], { stdout: "ignore", stderr: "ignore" });
      if (opened.exitCode !== 0) process.stderr.write(`Open this address in a browser on this host: ${url}\n`);
    },
    serve: (handler) => {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
      return { port: server.port ?? 0, stop: () => void server.stop(true) };
    },
  }),
);
