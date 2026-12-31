// Which job asks. GitHub signs a token for each job that says which repo it runs in, so
// a job can't speak for another repo, even one whose jobs share its role in AWS.
import { createPublicKey, verify } from "node:crypto";
import { refuse } from "./input.mjs";

const ISSUER = "https://token.actions.githubusercontent.com";
/** What the job asks its token for. AWS's sign-in has another, so neither works in place of the other. */
export const AUDIENCE = "github-access-app";

export const proof = { ok: (v) => typeof v === "string" && v.length < 10_000 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(v), says: "the job's own token from GitHub" };

async function keys({ fetch = globalThis.fetch, wait }) {
  for (let i = 1; ; i++) {
    try {
      const response = await fetch(`${ISSUER}/.well-known/jwks`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`it answered ${response.status}`);
      return (await response.json()).keys;
    } catch (e) {
      if (i >= 3) throw new Error(`GitHub didn't give the keys that jobs' tokens are signed with: ${e.message}`);
      await wait(500 * i);
    }
  }
}

/** The job's token, once GitHub's signature on it holds. */
export async function job(token, options, now = Date.now()) {
  const [head, body, signature] = token.split(".");
  let header, claims;
  try { [header, claims] = [head, body].map((part) => JSON.parse(Buffer.from(part, "base64url"))); } catch { refuse("proof isn't a token."); }
  const key = header.alg === "RS256" && (await keys(options)).find((k) => k.kid === header.kid && k.kty === "RSA");
  if (!key || !verify("RSA-SHA256", Buffer.from(`${head}.${body}`), createPublicKey({ key, format: "jwk" }), Buffer.from(signature, "base64url"))) refuse("GitHub didn't sign this proof.");
  const seconds = now / 1000;
  if (claims.iss !== ISSUER || claims.aud !== AUDIENCE || !(claims.exp > seconds - 60) || !((claims.nbf ?? 0) < seconds + 60)) refuse(`proof must be a token for ${AUDIENCE} that hasn't run out.`);
  return claims;
}

/** Refuses a job that asks for another repo than its own, or than Terraform lets it. jobs has the repos for each repo with jobs. */
export async function mayAsk({ org, repository, jobs, options }, token) {
  if (jobs && !Object.values(jobs).flat().includes(repository)) refuse(`No job may ask for this in ${repository}.`);
  if (!token) return undefined;
  const claims = await job(token, options), [owner, from] = String(claims.repository).split("/");
  const may = jobs ? Object.hasOwn(jobs, from) && jobs[from] : [from];
  if (owner.toLowerCase() !== org.toLowerCase() || !may || !may.includes(repository)) refuse(`A job of ${claims.repository} can't ask for ${repository}.`);
  return { repository: claims.repository, run: claims.run_id, by: claims.actor };
}
