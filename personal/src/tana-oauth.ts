import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { isRecord } from "../../src/guards";
import { Refusal } from "../../src/writers";

/**
 * Sign-in to Tana's hosted MCP server (OAuth 2.1, public client, S256 PKCE, loopback redirect) and the access token
 * other commands ask for. The refresh token rotates, so every refresh runs under a lock and stores the new one first.
 */
export const TANA_MCP_URL = "https://app.tana.inc/mcp";
export const KEYCHAIN_SERVICE = "cortex-desk-adapters.tana";
export const KEYCHAIN_NAME = "oauth";
export const SIGN_IN_EXPIRED = "Tana sign-in expired. Run desk-tana-login on this host.";
export const NOT_SIGNED_IN = "Not signed in to Tana. Run desk-tana-login on this host.";
export const SIGN_IN_UNREADABLE = "The stored Tana sign-in is unreadable. Run desk-tana-login on this host.";
export const SIGNED_IN = "Signed in to Tana.";
export const LOGIN_TIMEOUT_MS = 5 * 60_000;
export const LOCK_STALE_MS = 60_000;
/** Every request to Tana ends by this deadline, well before a held lock counts as stale. */
export const FETCH_TIMEOUT_MS = 15_000;
/** A cached access token is used until this long before it expires. */
export const EXPIRY_MARGIN_MS = 60_000;
const LOCK_POLL_MS = 50;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;

/** The one Keychain item holding the stored sign-in, behind an interface so tests need no Keychain. */
export interface SecretStore {
  get(): Promise<string | null>;
  set(value: string): Promise<void>;
}

export const keychainStore = (): SecretStore => ({
  get: () => Bun.secrets.get({ service: KEYCHAIN_SERVICE, name: KEYCHAIN_NAME }),
  set: (value) => Bun.secrets.set({ service: KEYCHAIN_SERVICE, name: KEYCHAIN_NAME, value }),
});

export interface StoredSignIn {
  clientId: string;
  tokenEndpoint: string;
  resource: string;
  refreshToken: string;
  /** The last access token and when it expires (epoch ms); absent when the server gave no lifetime. */
  accessToken?: string;
  accessExpiresAt?: number;
}

/** The stored sign-in after a token answer: the new access token cached when the answer gives its lifetime. */
function withAnswer(base: StoredSignIn, body: Record<string, unknown>, token: string, now: number): StoredSignIn {
  const { accessToken: _a, accessExpiresAt: _e, ...rest } = base;
  const refreshToken = str(body.refresh_token) ?? base.refreshToken;
  const lifetime = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : undefined;
  return lifetime ? { ...rest, refreshToken, accessToken: token, accessExpiresAt: now + lifetime * 1000 } : { ...rest, refreshToken };
}

const cached = (signIn: StoredSignIn, now: number): string | undefined =>
  signIn.accessToken && signIn.accessExpiresAt !== undefined && now < signIn.accessExpiresAt - EXPIRY_MARGIN_MS ? signIn.accessToken : undefined;

export const lockPath = (env: Env): string =>
  join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "cortex-desk-adapters", "tana-oauth.lock");

const keychainFailure = (error: unknown): Refusal =>
  new Refusal(
    `The macOS Keychain could not be used (${(error as Error).message}); run Tana commands in the principal's logged-in session (a LaunchAgent, not a LaunchDaemon).`,
  );

async function keychain<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (error) {
    throw keychainFailure(error);
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Runs one request, its body read included, under a deadline: the signal aborts it, and the race ends a fetch that ignores the signal. */
export async function withDeadline<T>(timeoutMs: number, what: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Refusal(`Tana did not answer the ${what} within ${timeoutMs / 1000} s.`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(fetcher: Fetch, url: string, what: string, timeoutMs: number): Promise<Record<string, unknown>> {
  return withDeadline(timeoutMs, `request for its ${what}`, async (signal) => {
    let response: Response;
    try {
      response = await fetcher(url, { headers: { Accept: "application/json" }, signal });
    } catch (error) {
      throw new Refusal(`Tana could not be reached for ${what} (${(error as Error).message}).`);
    }
    const body: unknown = response.ok ? await response.json().catch(() => undefined) : undefined;
    if (!isRecord(body)) throw new Refusal(`Tana's ${what} could not be read (HTTP ${response.status}).`);
    return body;
  });
}

/** RFC 8414 / RFC 9728 well-known URL: the well-known segment goes between the origin and the path. */
const wellKnown = (base: string, suffix: string): string => {
  const url = new URL(base);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return `${url.origin}/.well-known/${suffix}${path}`;
};

const httpsUrl = (v: unknown, name: string): string => {
  const s = str(v);
  if (!s || !s.startsWith("https://")) throw new Refusal(`Tana's authorization server gives no https ${name}.`);
  return s;
};

export interface AuthServer {
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
}

/** Finds the authorization server through the MCP server's protected-resource metadata and checks what login needs. */
export async function discover(fetcher: Fetch, mcpUrl = TANA_MCP_URL, timeoutMs = FETCH_TIMEOUT_MS): Promise<AuthServer> {
  const prm = await getJson(fetcher, wellKnown(mcpUrl, "oauth-protected-resource"), "protected-resource metadata", timeoutMs);
  const issuer = Array.isArray(prm.authorization_servers) ? str(prm.authorization_servers[0]) : undefined;
  if (!issuer) throw new Refusal("Tana's MCP server names no authorization server.");
  const meta = await getJson(fetcher, wellKnown(issuer, "oauth-authorization-server"), "authorization server metadata", timeoutMs);
  if (meta.issuer !== issuer) throw new Refusal("Tana's authorization server metadata names a different issuer.");
  const methods = Array.isArray(meta.code_challenge_methods_supported) ? meta.code_challenge_methods_supported : [];
  if (!methods.includes("S256")) throw new Refusal("Tana's authorization server does not offer S256 PKCE.");
  if (!str(meta.registration_endpoint)) throw new Refusal("Tana's authorization server advertises no client registration.");
  return {
    resource: str(prm.resource) ?? mcpUrl,
    authorizationEndpoint: httpsUrl(meta.authorization_endpoint, "authorization endpoint"),
    tokenEndpoint: httpsUrl(meta.token_endpoint, "token endpoint"),
    registrationEndpoint: httpsUrl(meta.registration_endpoint, "registration endpoint"),
  };
}

const b64url = (bytes: ArrayBuffer | Uint8Array): string => Buffer.from(bytes as ArrayBuffer).toString("base64url");
const randomText = (): string => b64url(crypto.getRandomValues(new Uint8Array(32)));

async function register(fetcher: Fetch, endpoint: string, redirectUri: string, timeoutMs: number): Promise<string> {
  return withDeadline(timeoutMs, "client registration", async (signal) => {
    let response: Response;
    try {
      response = await fetcher(endpoint, {
        signal,
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          client_name: "cortex-desk-adapters",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      });
    } catch (error) {
      throw new Refusal(`Tana could not be reached to register this client (${(error as Error).message}).`);
    }
    const body: unknown = await response.json().catch(() => undefined);
    const clientId = response.ok && isRecord(body) ? str(body.client_id) : undefined;
    if (!clientId) throw new Refusal(`Tana refused to register this client (HTTP ${response.status}).`);
    return clientId;
  });
}

async function postForm(
  fetcher: Fetch,
  url: string,
  form: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
  return withDeadline(timeoutMs, "token request", async (signal) => {
    let response: Response;
    try {
      response = await fetcher(url, {
        signal,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams(form).toString(),
      });
    } catch (error) {
      throw new Refusal(`Tana could not be reached (${(error as Error).message}).`);
    }
    const body: unknown = await response.json().catch(() => undefined);
    return { status: response.status, ok: response.ok, body: isRecord(body) ? body : {} };
  });
}

export interface LoginDeps {
  fetch: Fetch;
  store: SecretStore;
  now: () => number;
  openBrowser: (url: string) => unknown;
  /** Starts the loopback listener; the real one binds 127.0.0.1 on a port the system picks. */
  serve: (handler: (req: Request) => Response | Promise<Response>) => { port: number; stop: () => void };
  timeoutMs?: number;
  /** The deadline for each request to Tana; FETCH_TIMEOUT_MS by default. */
  fetchTimeoutMs?: number;
  mcpUrl?: string;
}

const page = (status: number, text: string) => new Response(`${text}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

/** One sign-in: register, send the principal to the browser, take the code on the loopback callback, store the refresh token. */
export async function login(deps: LoginDeps): Promise<string> {
  const timeoutMs = deps.timeoutMs ?? LOGIN_TIMEOUT_MS;
  const fetchTimeoutMs = deps.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
  const server = await discover(deps.fetch, deps.mcpUrl, fetchTimeoutMs);
  let expected: { state: string; startedAt: number } | undefined;
  let settle: (outcome: { code: string } | { error: string }) => void = () => {};
  const outcome = new Promise<{ code: string } | { error: string }>((resolve) => (settle = resolve));

  const handler = (req: Request): Response => {
    const url = new URL(req.url);
    if (url.pathname !== "/callback" || !expected) return page(404, "Not found.");
    const q = url.searchParams;
    let error: string | undefined;
    if (deps.now() - expected.startedAt > timeoutMs) error = "The sign-in answer came after 5 minutes; nothing was stored. Run desk-tana-login again.";
    else if (q.get("state") !== expected.state) error = "The sign-in answer did not carry the state this login sent; nothing was stored.";
    else if (q.get("error")) error = `Tana did not grant access (${q.get("error")}); nothing was stored.`;
    else if (!q.get("code")) error = "The sign-in answer carried no code; nothing was stored.";
    expected = undefined;
    if (error) {
      settle({ error });
      return page(400, error);
    }
    settle({ code: q.get("code")! });
    return page(200, "Tana answered. You can close this tab.");
  };

  const listener = deps.serve(handler);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const redirectUri = `http://127.0.0.1:${listener.port}/callback`;
    const clientId = await register(deps.fetch, server.registrationEndpoint, redirectUri, fetchTimeoutMs);
    const verifier = randomText();
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const state = randomText();
    const auth = new URL(server.authorizationEndpoint);
    for (const [k, v] of Object.entries({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      resource: server.resource,
    }))
      auth.searchParams.set(k, v);
    expected = { state, startedAt: deps.now() };
    deps.openBrowser(auth.toString());
    const timedOut = new Promise<{ error: string }>((resolve) => {
      timer = setTimeout(() => resolve({ error: "No sign-in answer came within 5 minutes; nothing was stored. Run desk-tana-login again." }), timeoutMs);
    });
    const answer = await Promise.race([outcome, timedOut]);
    if ("error" in answer) throw new Refusal(answer.error);

    const res = await postForm(deps.fetch, server.tokenEndpoint, {
      grant_type: "authorization_code",
      code: answer.code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: server.resource,
    }, fetchTimeoutMs);
    if (!res.ok) throw new Refusal(`Tana refused the sign-in code (HTTP ${res.status}${str(res.body.error) ? `, ${res.body.error}` : ""}); nothing was stored.`);
    const refreshToken = str(res.body.refresh_token);
    if (!refreshToken) throw new Refusal("Tana sent no refresh token; nothing was stored.");
    const base: StoredSignIn = { clientId, tokenEndpoint: server.tokenEndpoint, resource: server.resource, refreshToken };
    const token = str(res.body.access_token);
    const signIn = token ? withAnswer(base, res.body, token, deps.now()) : base;
    await keychain(() => deps.store.set(JSON.stringify(signIn)));
    return SIGNED_IN;
  } finally {
    if (timer) clearTimeout(timer);
    listener.stop();
  }
}

function readSignIn(text: string | null): StoredSignIn {
  if (!text) throw new Refusal(NOT_SIGNED_IN);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!isRecord(body)) throw new Refusal(SIGN_IN_UNREADABLE);
  const clientId = str(body.clientId);
  const tokenEndpoint = str(body.tokenEndpoint);
  const resource = str(body.resource);
  const refreshToken = str(body.refreshToken);
  if (!clientId || !tokenEndpoint || !resource || !refreshToken) throw new Refusal(SIGN_IN_UNREADABLE);
  const accessToken = str(body.accessToken);
  const accessExpiresAt = typeof body.accessExpiresAt === "number" ? body.accessExpiresAt : undefined;
  return { clientId, tokenEndpoint, resource, refreshToken, ...(accessToken && accessExpiresAt !== undefined ? { accessToken, accessExpiresAt } : {}) };
}

export interface TokenDeps {
  fetch: Fetch;
  store: SecretStore;
  now: () => number;
  lockDir: string;
  sleep: (ms: number) => Promise<unknown>;
  /** The deadline for the refresh request; FETCH_TIMEOUT_MS by default. */
  fetchTimeoutMs?: number;
}

/**
 * A directory made atomically; one older than LOCK_STALE_MS belongs to a process that died and is broken. The owner
 * file holds a token of this holder, so a holder whose lock was broken does not remove the next holder's lock.
 */
async function withLock<T>(deps: TokenDeps, work: () => Promise<T>): Promise<T> {
  await mkdir(dirname(deps.lockDir), { recursive: true, mode: 0o700 });
  const owner = randomText();
  const ownerFile = join(deps.lockDir, "owner");
  for (;;) {
    try {
      await mkdir(deps.lockDir);
      try {
        await writeFile(ownerFile, owner, { mode: 0o600 });
      } catch (error) {
        await rm(deps.lockDir, { recursive: true, force: true });
        throw error;
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const held = await stat(deps.lockDir).catch(() => undefined);
      if (held && deps.now() - held.mtimeMs > LOCK_STALE_MS) await rm(deps.lockDir, { recursive: true, force: true });
      else if (held) await deps.sleep(LOCK_POLL_MS);
    }
  }
  try {
    return await work();
  } finally {
    const holder = await readFile(ownerFile, "utf8").catch(() => undefined);
    if (holder === owner) await rm(deps.lockDir, { recursive: true, force: true });
  }
}

/**
 * An access token for Tana's MCP server: the cached one while it has more than a minute left, else a refresh under
 * the lock that stores the rotated refresh token and the new access token before returning.
 */
export async function accessToken(deps: TokenDeps): Promise<string> {
  const hit = cached(readSignIn(await keychain(() => deps.store.get())), deps.now());
  if (hit) return hit;
  return withLock(deps, async () => {
    const signIn = readSignIn(await keychain(() => deps.store.get()));
    const again = cached(signIn, deps.now());
    if (again) return again;
    const res = await postForm(deps.fetch, signIn.tokenEndpoint, {
      grant_type: "refresh_token",
      refresh_token: signIn.refreshToken,
      client_id: signIn.clientId,
      resource: signIn.resource,
    }, deps.fetchTimeoutMs ?? FETCH_TIMEOUT_MS);
    if (res.body.error === "invalid_grant") throw new Refusal(SIGN_IN_EXPIRED);
    if (!res.ok) throw new Refusal(`Tana refused the token refresh with HTTP ${res.status}.`);
    const token = str(res.body.access_token);
    if (!token) throw new Refusal("Tana's token refresh answer carried no access token.");
    await keychain(() => deps.store.set(JSON.stringify(withAnswer(signIn, res.body, token, deps.now()))));
    return token;
  });
}

/** The real dependencies: the Keychain, fetch, the clock and the adapters' state directory. */
export const tokenDeps = (env: Env): TokenDeps => ({
  fetch: (url, init) => fetch(url, init),
  store: keychainStore(),
  now: Date.now,
  lockDir: lockPath(env),
  sleep: (ms) => Bun.sleep(ms),
});

export interface Outcome {
  code: 0 | 1;
  stdout: string;
  stderr: string;
}

/**
 * Runs a command's main: its result line on stdout and the notes it gave on stderr, exit 0; or, on failure, nothing on
 * stdout and the failure as one stderr line, exit 1.
 */
export async function settle(main: (note: (line: string) => void) => Promise<string | void>): Promise<Outcome> {
  const notes: string[] = [];
  try {
    const line = await main((note) => notes.push(note));
    return { code: 0, stdout: line ? `${line}\n` : "", stderr: notes.map((n) => `${n}\n`).join("") };
  } catch (error) {
    const sentence = error instanceof Refusal ? error.message : `The Tana command failed: ${(error as Error).message}`;
    return { code: 1, stdout: "", stderr: `${sentence.replace(/\s*\n\s*/g, " ")}\n` };
  }
}

/** Bin plumbing: print the result line, or the failure as one stderr line and exit 1. */
export async function runTana(main: (note: (line: string) => void) => Promise<string | void>): Promise<never> {
  const outcome = await settle(main);
  process.stderr.write(outcome.stderr);
  process.stdout.write(outcome.stdout);
  process.exit(outcome.code);
}
