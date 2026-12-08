import { afterEach, beforeEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accessToken,
  KEYCHAIN_SERVICE,
  EXPIRY_MARGIN_MS,
  FETCH_TIMEOUT_MS,
  LOCK_STALE_MS,
  LOGIN_TIMEOUT_MS,
  lockPath,
  login,
  SIGN_IN_EXPIRED,
  TANA_MCP_URL,
  type Fetch,
  type SecretStore,
} from "../src/tana-oauth";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tana-oauth-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const AS = "https://auth.test";
const PRM = { resource: TANA_MCP_URL, authorization_servers: [AS] };
const ASMETA = {
  issuer: AS,
  authorization_endpoint: `${AS}/oauth/authorize`,
  token_endpoint: `${AS}/oauth/token`,
  registration_endpoint: `${AS}/oauth/register`,
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
};

function memoryStore(initial: string | null = null) {
  const state = { value: initial, sets: 0 };
  const store: SecretStore = {
    get: async () => state.value,
    set: async (value) => {
      state.value = value;
      state.sets++;
    },
  };
  return { store, state };
}

const brokenStore: SecretStore = {
  get: async () => {
    throw new Error("User interaction is not allowed.");
  },
  set: async () => {
    throw new Error("User interaction is not allowed.");
  },
};

type Call = { url: string; method: string; body: string };

/** A fake Tana: protected-resource metadata, authorization server metadata, registration and the token endpoint. */
function fakeTana(opts: { asMeta?: object; token?: (form: URLSearchParams) => Response } = {}) {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, method, body });
    if (url === "https://app.tana.inc/.well-known/oauth-protected-resource/mcp") return Response.json(PRM);
    if (url === `${AS}/.well-known/oauth-authorization-server`) return Response.json(opts.asMeta ?? ASMETA);
    if (url === ASMETA.registration_endpoint) return Response.json({ client_id: "client-1", ...JSON.parse(body) }, { status: 201 });
    if (url === ASMETA.token_endpoint) {
      const form = new URLSearchParams(body);
      return opts.token ? opts.token(form) : Response.json({ access_token: "at-1", refresh_token: "rt-1", token_type: "Bearer", expires_in: 3600 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetch, calls };
}

/** Starts a login with a captured callback handler; resolves the authorization URL once the browser would open. */
function startLogin(extra: { fetch?: Fetch; store?: SecretStore; now?: () => number; timeoutMs?: number; fetchTimeoutMs?: number } = {}) {
  const tana = fakeTana();
  const mem = memoryStore();
  let handler: ((req: Request) => Response | Promise<Response>) | undefined;
  let stopped = false;
  let opened: (url: URL) => void = () => {};
  const authUrl = new Promise<URL>((resolve) => (opened = resolve));
  const done = login({
    fetch: extra.fetch ?? tana.fetch,
    store: extra.store ?? mem.store,
    now: extra.now ?? Date.now,
    timeoutMs: extra.timeoutMs,
    fetchTimeoutMs: extra.fetchTimeoutMs,
    openBrowser: (url) => opened(new URL(url)),
    serve: (h) => {
      handler = h;
      return { port: 54321, stop: () => (stopped = true) };
    },
  });
  const request = (pathAndQuery: string) => handler!(new Request(`http://127.0.0.1:54321${pathAndQuery}`));
  const callback = (query: string) => request(`/callback?${query}`);
  return { done, authUrl, callback, request, tana, mem, stopped: () => stopped };
}

const b64url = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("base64url");

it("signs in: discovers the server, registers, sends S256 PKCE and a random state, exchanges the code and stores the refresh token", async () => {
  const run = startLogin();
  const url = await run.authUrl;
  expect(url.origin + url.pathname).toBe(ASMETA.authorization_endpoint);
  const q = url.searchParams;
  expect(q.get("response_type")).toBe("code");
  expect(q.get("client_id")).toBe("client-1");
  expect(q.get("redirect_uri")).toBe("http://127.0.0.1:54321/callback");
  expect(q.get("code_challenge_method")).toBe("S256");
  expect(q.get("resource")).toBe(TANA_MCP_URL);
  const state = q.get("state")!;
  expect(state.length).toBeGreaterThanOrEqual(32);

  const page = await run.callback(`code=code-1&state=${state}`);
  expect(page.status).toBe(200);
  expect(await page.text()).not.toContain("rt-1");
  const message = await run.done;
  expect(message).toBe("Signed in to Tana.");
  expect(run.stopped()).toBe(true);

  const register = run.tana.calls.find((c) => c.url === ASMETA.registration_endpoint)!;
  expect(JSON.parse(register.body)).toMatchObject({
    redirect_uris: ["http://127.0.0.1:54321/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    token_endpoint_auth_method: "none",
  });
  const tokenCall = run.tana.calls.find((c) => c.url === ASMETA.token_endpoint)!;
  const form = new URLSearchParams(tokenCall.body);
  expect(form.get("grant_type")).toBe("authorization_code");
  expect(form.get("code")).toBe("code-1");
  expect(form.get("client_id")).toBe("client-1");
  expect(form.get("redirect_uri")).toBe("http://127.0.0.1:54321/callback");
  const verifier = form.get("code_verifier")!;
  expect(verifier.length).toBeGreaterThanOrEqual(43);
  expect(q.get("code_challenge")).toBe(b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));

  expect(JSON.parse(run.mem.state.value!)).toMatchObject({ clientId: "client-1", tokenEndpoint: ASMETA.token_endpoint, resource: TANA_MCP_URL, refreshToken: "rt-1", accessToken: "at-1" });
});

it("uses a new state and verifier for every login", async () => {
  const a = startLogin();
  const b = startLogin();
  const [ua, ub] = await Promise.all([a.authUrl, b.authUrl]);
  expect(ua.searchParams.get("state")).not.toBe(ub.searchParams.get("state"));
  expect(ua.searchParams.get("code_challenge")).not.toBe(ub.searchParams.get("code_challenge"));
  await a.callback(`code=x&state=${ua.searchParams.get("state")}`);
  await b.callback(`code=x&state=${ub.searchParams.get("state")}`);
  await Promise.all([a.done, b.done]);
});

it("ignores requests to other paths, such as the favicon, and keeps waiting", async () => {
  const run = startLogin();
  const url = await run.authUrl;
  expect((await run.request("/favicon.ico")).status).toBe(404);
  expect((await run.request("/elsewhere?code=c&state=forged")).status).toBe(404);
  await run.callback(`code=c&state=${url.searchParams.get("state")}`);
  expect(await run.done).toBe("Signed in to Tana.");
});

it("fails and stores nothing when the callback's state is not the one sent", async () => {
  const run = startLogin();
  await run.authUrl;
  const page = await run.callback("code=code-1&state=forged");
  expect(page.status).toBe(400);
  await expect(run.done).rejects.toThrow("state");
  expect(run.mem.state.sets).toBe(0);
  expect(run.tana.calls.some((c) => c.url === ASMETA.token_endpoint)).toBe(false);
  expect(run.stopped()).toBe(true);
});

it("fails and stores nothing when the callback arrives after 5 minutes", async () => {
  let t = 1_000_000;
  const run = startLogin({ now: () => t });
  const url = await run.authUrl;
  t += LOGIN_TIMEOUT_MS + 1;
  const page = await run.callback(`code=code-1&state=${url.searchParams.get("state")}`);
  expect(page.status).toBe(400);
  await expect(run.done).rejects.toThrow("5 minutes");
  expect(run.mem.state.sets).toBe(0);
  expect(run.tana.calls.some((c) => c.url === ASMETA.token_endpoint)).toBe(false);
});

it("fails and stores nothing when no callback comes before the timeout", async () => {
  const run = startLogin({ timeoutMs: 20 });
  await run.authUrl;
  await expect(run.done).rejects.toThrow("5 minutes");
  expect(run.mem.state.sets).toBe(0);
  expect(run.stopped()).toBe(true);
});

it("says so when the principal denies access, and stores nothing", async () => {
  const run = startLogin();
  const url = await run.authUrl;
  await run.callback(`error=access_denied&state=${url.searchParams.get("state")}`);
  await expect(run.done).rejects.toThrow("access_denied");
  expect(run.mem.state.sets).toBe(0);
});

it("refuses an authorization server without client registration or S256, before opening the browser", async () => {
  for (const asMeta of [{ ...ASMETA, registration_endpoint: undefined }, { ...ASMETA, code_challenge_methods_supported: ["plain"] }]) {
    const tana = fakeTana({ asMeta });
    let opened = false;
    const done = login({ fetch: tana.fetch, store: memoryStore().store, now: Date.now, openBrowser: () => (opened = true), serve: () => ({ port: 1, stop: () => {} }) });
    await expect(done).rejects.toThrow(/registration|S256/);
    expect(opened).toBe(false);
  }
});

it("names the Keychain when the sign-in cannot be stored", async () => {
  const run = startLogin({ store: brokenStore });
  const url = await run.authUrl;
  await run.callback(`code=c&state=${url.searchParams.get("state")}`);
  await expect(run.done).rejects.toThrow("Keychain");
});

const stored = (refreshToken = "rt-0") => JSON.stringify({ clientId: "client-1", tokenEndpoint: ASMETA.token_endpoint, resource: TANA_MCP_URL, refreshToken });

/** A token endpoint that rotates the refresh token on every use and refuses a used one, the way a rotating server does. */
function rotatingServer(delayMs = 0) {
  const server = { current: "rt-0", n: 0, inflight: 0, maxInflight: 0, refreshes: 0 };
  const fetch: Fetch = async (url, init) => {
    expect(url).toBe(ASMETA.token_endpoint);
    const form = new URLSearchParams(String(init?.body));
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("client_id")).toBe("client-1");
    server.inflight++;
    server.maxInflight = Math.max(server.maxInflight, server.inflight);
    await Bun.sleep(delayMs);
    server.inflight--;
    server.refreshes++;
    if (form.get("refresh_token") !== server.current) return Response.json({ error: "invalid_grant" }, { status: 400 });
    server.n++;
    server.current = `rt-${server.n}`;
    return Response.json({ access_token: `at-${server.n}`, refresh_token: server.current, token_type: "Bearer", expires_in: 3600 });
  };
  return { fetch, server };
}

const tokenDeps = (fetch: Fetch, store: SecretStore, extra: Partial<Parameters<typeof accessToken>[0]> = {}) => ({
  fetch,
  store,
  now: Date.now,
  lockDir: join(dir, "state", "tana-oauth.lock"),
  sleep: (ms: number) => Bun.sleep(ms),
  ...extra,
});

it("refreshes, stores the rotated refresh token and the access token in the Keychain item before returning, and returns it", async () => {
  const { fetch, server } = rotatingServer();
  const mem = memoryStore(stored());
  let now = 1_000_000;
  const deps = tokenDeps(fetch, mem.store, { now: () => now });
  expect(await accessToken(deps)).toBe("at-1");
  expect(server.refreshes).toBe(1);
  expect(JSON.parse(mem.state.value!)).toMatchObject({ clientId: "client-1", refreshToken: "rt-1", accessToken: "at-1", accessExpiresAt: now + 3_600_000 });
  expect(existsSync(join(dir, "state", "tana-oauth.lock"))).toBe(false);
});

it("returns the cached access token on a second call, and refreshes once a minute before it expires", async () => {
  const { fetch, server } = rotatingServer();
  const mem = memoryStore(stored());
  let now = 1_000_000;
  const deps = tokenDeps(fetch, mem.store, { now: () => now });
  expect(await accessToken(deps)).toBe("at-1");
  expect(await accessToken(deps)).toBe("at-1");
  expect(server.refreshes).toBe(1);
  now += 3_600_000 - EXPIRY_MARGIN_MS - 1;
  expect(await accessToken(deps)).toBe("at-1");
  expect(server.refreshes).toBe(1);
  now += 1;
  expect(await accessToken(deps)).toBe("at-2");
  expect(server.refreshes).toBe(2);
  expect(JSON.parse(mem.state.value!)).toMatchObject({ refreshToken: "rt-2", accessToken: "at-2", accessExpiresAt: now + 3_600_000 });
  expect(await accessToken(deps)).toBe("at-2");
  expect(server.refreshes).toBe(2);
});

it("keeps the old refresh token when the server does not rotate it", async () => {
  const fetch: Fetch = async () => Response.json({ access_token: "at-x", token_type: "Bearer" });
  const mem = memoryStore(stored("rt-keep"));
  expect(await accessToken(tokenDeps(fetch, mem.store))).toBe("at-x");
  expect(JSON.parse(mem.state.value!).refreshToken).toBe("rt-keep");
  expect(JSON.parse(mem.state.value!).accessToken).toBeUndefined();
});

it("does not cache an access token the server gives no lifetime for", async () => {
  let refreshes = 0;
  const fetch: Fetch = async () => Response.json({ access_token: `at-${++refreshes}`, token_type: "Bearer" });
  const mem = memoryStore(stored());
  expect(await accessToken(tokenDeps(fetch, mem.store))).toBe("at-1");
  expect(await accessToken(tokenDeps(fetch, mem.store))).toBe("at-2");
});

it("runs one refresh when two commands ask at the same moment, and both get a valid token", async () => {
  const { fetch, server } = rotatingServer(30);
  const mem = memoryStore(stored());
  const tokens = await Promise.all([accessToken(tokenDeps(fetch, mem.store)), accessToken(tokenDeps(fetch, mem.store))]);
  expect(server.maxInflight).toBe(1);
  expect(server.refreshes).toBe(1);
  expect(tokens).toEqual(["at-1", "at-1"]);
  expect(JSON.parse(mem.state.value!).refreshToken).toBe(server.current);
});

it("waits for a lock another process holds, then refreshes", async () => {
  const { fetch } = rotatingServer();
  const mem = memoryStore(stored());
  const lock = join(dir, "state", "tana-oauth.lock");
  mkdirSync(lock, { recursive: true });
  let slept = 0;
  const sleep = async () => {
    slept++;
    rmSync(lock, { recursive: true, force: true });
  };
  expect(await accessToken(tokenDeps(fetch, mem.store, { sleep }))).toBe("at-1");
  expect(slept).toBe(1);
});

it("breaks a lock older than 60 seconds", async () => {
  const { fetch } = rotatingServer();
  const mem = memoryStore(stored());
  const lock = join(dir, "state", "tana-oauth.lock");
  mkdirSync(lock, { recursive: true });
  const old = new Date(Date.now() - LOCK_STALE_MS - 1000);
  utimesSync(lock, old, old);
  const sleep = async () => {
    throw new Error("should not wait for a stale lock");
  };
  expect(await accessToken(tokenDeps(fetch, mem.store, { sleep }))).toBe("at-1");
  expect(existsSync(lock)).toBe(false);
});

it("says the sign-in expired when the server refuses the refresh with invalid_grant, and frees the lock", async () => {
  const fetch: Fetch = async () => Response.json({ error: "invalid_grant", error_description: "expired" }, { status: 400 });
  const mem = memoryStore(stored());
  await expect(accessToken(tokenDeps(fetch, mem.store))).rejects.toThrow(SIGN_IN_EXPIRED);
  expect(mem.state.sets).toBe(0);
  expect(existsSync(join(dir, "state", "tana-oauth.lock"))).toBe(false);
});

it("reports another refused refresh with its status, not as an expired sign-in", async () => {
  const fetch: Fetch = async () => new Response("down", { status: 503 });
  await expect(accessToken(tokenDeps(fetch, memoryStore(stored()).store))).rejects.toThrow("HTTP 503");
});

it("names the Keychain, not a refresh error, when the Keychain cannot be read, and makes no request", async () => {
  let fetched = false;
  const fetch: Fetch = async () => {
    fetched = true;
    return Response.json({});
  };
  const err = await accessToken(tokenDeps(fetch, brokenStore)).catch((e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toContain("Keychain");
  expect((err as Error).message).not.toContain("expired");
  expect(fetched).toBe(false);
});

it("names the Keychain when the rotated refresh token cannot be stored", async () => {
  const { fetch } = rotatingServer();
  const store: SecretStore = { get: async () => stored(), set: brokenStore.set };
  await expect(accessToken(tokenDeps(fetch, store))).rejects.toThrow("Keychain");
});

it("asks to sign in when nothing is stored", async () => {
  await expect(accessToken(tokenDeps(rotatingServer().fetch, memoryStore().store))).rejects.toThrow("Run desk-tana-login on this host.");
});

it("keeps the lock under the adapters' state directory and the sign-in under its Keychain service", () => {
  expect(lockPath({ XDG_STATE_HOME: "/s" })).toBe("/s/cortex-desk-adapters/tana-oauth.lock");
  expect(KEYCHAIN_SERVICE).toBe("cortex-desk-adapters.tana");
});

it("a command whose refresh is refused exits non-zero with the sign-in line on stderr", () => {
  const script = join(import.meta.dir, "fixtures", "tana-token-expired.ts");
  const run = Bun.spawnSync(["bun", script], { env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: dir }, timeout: 10_000 });
  expect(run.exitCode).toBe(1);
  expect(run.stdout.toString()).toBe("");
  expect(run.stderr.toString().trim().split("\n")).toEqual([SIGN_IN_EXPIRED]);
});

/** A Tana that never answers and ignores the abort signal, so only the caller's own deadline can end the wait. */
const hangs: Fetch = () => new Promise<Response>(() => {});

it("gives every request a deadline well under the lock's stale age", () => {
  expect(FETCH_TIMEOUT_MS).toBeLessThanOrEqual(LOCK_STALE_MS / 2);
});

it("passes an abort signal to every request", async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  const tana = fakeTana();
  const fetch: Fetch = (url, init) => {
    signals.push(init?.signal);
    return tana.fetch(url, init);
  };
  const run = startLogin({ fetch });
  const url = await run.authUrl;
  await run.callback(`code=c&state=${url.searchParams.get("state")}`);
  await run.done;
  await accessToken(tokenDeps(rotatingServer().fetch, memoryStore(stored()).store, { fetch: (u, i) => (signals.push(i?.signal), rotatingServer().fetch(u, i)) }));
  expect(signals).toHaveLength(5);
  for (const s of signals) expect(s).toBeInstanceOf(AbortSignal);
});

it("gives up on a refresh Tana does not answer in time, as a transport failure, stores nothing and frees the lock", async () => {
  const mem = memoryStore(stored());
  const err = await accessToken(tokenDeps(hangs, mem.store, { fetchTimeoutMs: 20 })).catch((e: Error) => e);
  expect((err as Error).message).toContain("did not answer");
  expect((err as Error).message).not.toContain("expired");
  expect(mem.state.sets).toBe(0);
  expect(existsSync(join(dir, "state", "tana-oauth.lock"))).toBe(false);
});

it("gives up on a login whose discovery Tana does not answer in time, before opening the browser", async () => {
  let opened = false;
  const done = login({ fetch: hangs, store: memoryStore().store, now: Date.now, fetchTimeoutMs: 20, openBrowser: () => (opened = true), serve: () => ({ port: 1, stop: () => {} }) });
  await expect(done).rejects.toThrow("did not answer");
  expect(opened).toBe(false);
});

it("gives up on a code exchange Tana does not answer in time, and stores nothing", async () => {
  const tana = fakeTana();
  const fetch: Fetch = (url, init) => (url === ASMETA.token_endpoint ? hangs(url, init) : tana.fetch(url, init));
  const run = startLogin({ fetch, fetchTimeoutMs: 20 });
  const url = await run.authUrl;
  await run.callback(`code=c&state=${url.searchParams.get("state")}`);
  await expect(run.done).rejects.toThrow("did not answer");
  expect(run.mem.state.sets).toBe(0);
});

it("leaves alone a lock another process took after breaking this one", async () => {
  const lock = join(dir, "state", "tana-oauth.lock");
  const server = rotatingServer();
  const fetch: Fetch = async (url, init) => {
    rmSync(lock, { recursive: true, force: true });
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), "someone-else");
    return server.fetch(url, init);
  };
  expect(await accessToken(tokenDeps(fetch, memoryStore(stored()).store))).toBe("at-1");
  expect(readFileSync(join(lock, "owner"), "utf8")).toBe("someone-else");
});
