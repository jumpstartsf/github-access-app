// Signs in to GitHub as the app, and gets tokens that hold one function's
// permissions and nothing more.

const API = "https://api.github.com";

export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

const base64url = (data) => Buffer.from(data).toString("base64url");

/** The app's own sign-in: good for 9 minutes, signed by the key in KMS. */
export async function appJwt(appId, sign, now = Date.now()) {
  const seconds = Math.floor(now / 1000);
  // A minute back, in case this clock is ahead of GitHub's.
  const body = [{ alg: "RS256", typ: "JWT" }, { iat: seconds - 60, exp: seconds + 480, iss: String(appId) }]
    .map((part) => base64url(JSON.stringify(part))).join(".");
  return `${body}.${base64url(await sign(Buffer.from(body)))}`;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One request. A read is tried again when GitHub has a problem of its own. */
export async function request(token, method, path, body, { fetch = globalThis.fetch, wait = pause } = {}) {
  const tries = method === "GET" ? 3 : 1;
  for (let i = 1; ; i++) {
    let response, failure;
    try {
      response = await fetch(API + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "github-access-app",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      failure = new GitHubError(`GitHub didn't answer ${method} ${path}: ${e.message}`, 0);
    }
    if (response?.ok) return response.status === 204 ? null : response.json();
    if (response) {
      const { message = "" } = await response.json().catch(() => ({}));
      failure = new GitHubError(`GitHub answered ${response.status} to ${method} ${path}${message ? `: ${message}` : ""}`, response.status);
    }
    if (i >= tries || (response && response.status < 500)) throw failure;
    await wait(500 * i);
  }
}

const RANK = { read: 1, write: 2, admin: 3 };
/** What the app lacks, as "name: level". */
export const missing = (wanted, has) => Object.entries(wanted)
  .filter(([name, level]) => (RANK[has?.[name]] ?? 0) < RANK[level]).map(([name, level]) => `${name}: ${level}`);

/** The app's own sign-in, once it is known to be installed and running on the organization. */
export async function signIn({ org, appId, sign, ...options }) {
  const jwt = await appJwt(appId, sign);
  let installation;
  try {
    installation = await request(jwt, "GET", `/orgs/${encodeURIComponent(org)}/installation`, undefined, options);
  } catch (e) {
    if (e.status === 404) throw new GitHubError(`The app ${appId} isn't installed on ${org}. An org owner can install it: https://github.com/organizations/${org}/settings/installations`, 404);
    if (e.status === 401) throw new GitHubError(`GitHub doesn't accept this key for the app ${appId}. Either the app's ID is wrong, or the key was deleted on GitHub.`, 401);
    throw e;
  }
  if (installation.suspended_at) throw new GitHubError(`The app ${appId} is suspended on ${org}. An org owner can turn it back on: ${installation.html_url}`, 403);
  return { jwt, installation };
}

/**
 * A token with exactly these permissions, for every repo the app is installed on,
 * or only for the ones named.
 */
export async function installationToken({ org, appId, sign, permissions, repositories, ...options }) {
  const { jwt, installation } = await signIn({ org, appId, sign, ...options });
  const lacks = missing(permissions, installation.permissions);
  if (lacks.length) throw new GitHubError(`The app ${appId} lacks these permissions on ${org}: ${lacks.join(", ")}. An org owner adds them in the app's settings, then accepts them: ${installation.html_url}`, 403);
  const made = await request(jwt, "POST", `/app/installations/${installation.id}/access_tokens`, { permissions, ...(repositories?.length ? { repositories } : {}) }, options);
  // GitHub adds metadata: read to every token. Anything else we didn't ask for means it went wrong.
  const extra = Object.entries(made.permissions ?? {}).filter(([name, level]) => name !== "metadata" && RANK[level] > (RANK[permissions[name]] ?? 0));
  if (extra.length) {
    await revoke(made.token, options);
    throw new GitHubError(`GitHub gave more than was asked for: ${extra.map(([name, level]) => `${name}: ${level}`).join(", ")}`, 0);
  }
  return { token: made.token, expires_at: made.expires_at, permissions: made.permissions, bot: `${installation.app_slug}[bot]` };
}

/** Ends a token before its hour is up. */
export async function revoke(token, options) {
  await request(token, "DELETE", "/installation/token", undefined, options).catch(() => {});
}
