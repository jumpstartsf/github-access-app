// Calls the dev copy as its callers do: each test signs in as one caller's AWS role
// and invokes a live function.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
export const ORG = "jumpstartsf", REPO = "github-access-app-test", OFF_LIMITS = "github-access-app-test-off-limits", TEAM = "access-app-test";
const { AWS_ACCOUNT_ID: account, AWS_REGION: region, AWS_WEB_IDENTITY_TOKEN_FILE: identity } = process.env;

/** The aws CLI as one of the test roles. */
export async function aws(role, ...args) {
  const env = { ...process.env, AWS_ROLE_ARN: `arn:aws:iam::${account}:role/aws-dev-github-access-test-${role}-role`, AWS_WEB_IDENTITY_TOKEN_FILE: identity, AWS_ROLE_SESSION_NAME: `test-${role}` };
  try {
    return { ok: true, out: (await execute("aws", args, { env })).stdout };
  } catch (e) {
    return { ok: false, out: String(e.stderr ?? e.message) };
  }
}

/** Invokes a function as a role. What it won't do comes back as refused, its failure as error, and AWS's refusal as denied. */
export async function invoke(role, name, payload = {}, qualifier = "live") {
  const folder = await mkdtemp(join(tmpdir(), "access-")), file = join(folder, "out.json");
  try {
    const r = await aws(role, "lambda", "invoke", "--region", region, "--function-name", `aws-dev-github-access-${name}-fn`, ...(qualifier ? ["--qualifier", qualifier] : []),
      "--cli-binary-format", "raw-in-base64-out", "--payload", JSON.stringify(payload), file);
    if (!r.ok) return /AccessDenied/.test(r.out) ? { denied: true } : { error: r.out };
    const body = JSON.parse(await readFile(file, "utf8"));
    if (body?.token) console.log(`::add-mask::${body.token}`);
    if (JSON.parse(r.out).FunctionError) return { error: body.errorMessage };
    return body?.refused ? { refused: body.refused, error: body.refused } : { body };
  } finally {
    await rm(folder, { recursive: true });
  }
}

export async function github(token, method, path, body) {
  const r = await fetch(`https://api.github.com${path}`, {
    method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "github-access-app-tests" },
  });
  return { status: r.status, body: r.status === 204 ? null : await r.json().catch(() => null) };
}
