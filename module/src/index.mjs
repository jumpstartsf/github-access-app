// The entry point of every function. FUNCTION says which one this copy is, and
// Terraform sets it: a request can't change it.
//
//   {}                             gives the function's token, or, for one that does
//                                  the work itself, what that work is
//                                  or {"refused": "why"} when it won't do it
//   {"check": true}                proves the whole path works, and gives nothing
//   {"check": true, "deploy": true}  the same, before a new version takes over
import { FUNCTIONS } from "./functions.mjs";
import { installationToken, request, revoke, signIn } from "./github.mjs";
import { refuse, RefusedError } from "./input.mjs";
import { appId, NotReadyError, signer } from "./key.mjs";
import { mayAsk } from "./proof.mjs";

const list = (text) => (text ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function configuration(env) {
  const spec = FUNCTIONS[env.FUNCTION];
  if (!spec) throw new Error(`FUNCTION is ${env.FUNCTION}, which isn't one of ${Object.keys(FUNCTIONS).join(", ")}`);
  if (!env.ORG || !/^\d*$/.test(env.APP_ID ?? "") || !list(env.KEYS).length) throw new Error("ORG and KEYS have to be set, and APP_ID has to be a number");
  return { name: env.FUNCTION, spec, org: env.ORG, appId: env.APP_ID, appParameter: env.APP_PARAMETER, keys: list(env.KEYS), repositories: list(env.REPOSITORIES), machines: JSON.parse(env.MACHINES || "{}"), jobs: env.JOB_REPOSITORIES ? JSON.parse(env.JOB_REPOSITORIES) : undefined };
}

export async function run(event, env, { kms, readParameter, alias, wait = pause, log = console.log, ...options } = {}) {
  const c = configuration(env);
  const note = (what) => log(JSON.stringify({ function: c.name, org: c.org, ...what }));
  const app = async () => {
    // The setup page saves the ID there. The next apply puts it in APP_ID.
    const id = c.appId || await appId(c.appParameter, readParameter);
    if (!id) throw new NotReadyError("app", "This has no GitHub app yet: open the setup page, or set github.app_id.");
    return { org: c.org, appId: id, sign: await signer(c.keys, kms), wait, ...options };
  };
  const token = async (permissions = c.spec.permissions, repositories = c.repositories) => installationToken({ ...await app(), permissions, repositories });

  if (event?.check === true) {
    // Terraform ran this copy's last check when it removes the function.
    if (event.tf?.action === "delete") return { ok: true };
    for (let i = 1; ; i++) {
      try {
        if (c.spec.as === "app") {
          await request((await signIn(await app())).jwt, "GET", "/app", undefined, { wait, ...options });
          note({ check: "ok" });
          return { ok: true };
        }
        const made = await token();
        await request(made.token, "GET", c.spec.check?.(c.org) ?? "/installation/repositories?per_page=1", undefined, { wait, ...options });
        await revoke(made.token, { wait, ...options });
        note({ check: "ok" });
        return { ok: true };
      } catch (e) {
        // The first deploy makes the place the key goes, so there is none yet.
        if (e instanceof NotReadyError && event.deploy === true) {
          note({ check: `no ${e.waiting} yet` });
          return { ok: true, waiting: e.waiting };
        }
        // AWS takes a few seconds to know a new role.
        if (event.deploy === true && e.name === "AccessDeniedException" && i < 6) { await wait(5000); continue; }
        note({ check: "failed", error: e.message });
        throw e;
      }
    }
  }

  if (c.spec.as === "app") return workAsApp(c, app, note, event, { wait, ...options });
  if (c.spec.as === "machine") return workForMachine(c, alias, token, note, event, { wait, ...options });
  if (c.spec.gives === "work") return work(c, token, note, event, { wait, ...options });

  const unknown = Object.keys(event ?? {});
  if (unknown.length) refuse(`${c.name} takes no settings, and got ${unknown.join(", ")}`);
  const { bot, ...made } = await token();
  note({ gave: "token", expires_at: made.expires_at, permissions: made.permissions });
  return made;
}

/** What to take in place of an answer GitHub gives for a normal reason. */
const or = (status, value) => (e) => { if (e.status === status) return value; throw e; };

/** Runs one request of a function that does the work, with a token for its one repo that ends with it. */
async function work(c, token, note, event, options) {
  let input, made, asked;
  try {
    input = c.spec.read(event);
    const { repository } = input;
    if (c.repositories.length && !c.repositories.includes(repository)) refuse(`This isn't allowed to work on ${repository}.`);
    if (c.spec.jobs) asked = await mayAsk({ org: c.org, repository, jobs: c.jobs, options }, input.proof);
    made = await token(c.spec.needs(input), [repository]);
    const api = (method, path, body) => request(made.token, method, `/repos/${c.org}/${repository}${path}`, body, options);
    const result = await c.spec.work({ api, or, org: c.org, repository, bot: made.bot }, input);
    note({ did: c.spec.logged?.(result) ?? result, repository, ...(asked ? { asked } : {}) });
    return result;
  } catch (e) {
    note({ [e instanceof RefusedError ? "refused" : "failed"]: e.message, repository: input?.repository, ...(asked ? { asked } : {}) });
    throw e;
  } finally {
    if (made) await revoke(made.token, options);
  }
}

/**
 * Runs one request of a machine. AWS lets each machine call only the alias with its name, so
 * the alias says which one it is, and Terraform which labels it has.
 */
async function workForMachine(c, alias, token, note, event, options) {
  const machine = /^machine-(.+)$/.exec(alias ?? "")?.[1], labels = Object.hasOwn(c.machines, machine) ? c.machines[machine] : undefined;
  let made, keep;
  try {
    if (!labels) refuse("Only a machine on the list may ask for this.");
    const input = c.spec.read(event);
    const { bot, ...given } = made = await token(c.spec.needs(input), []);
    if (!Object.keys(input).length) {
      note({ gave: "token", machine, expires_at: made.expires_at, permissions: made.permissions });
      keep = true;
      return given;
    }
    const api = (method, path, body) => request(made.token, method, `/orgs/${c.org}${path}`, body, options);
    const result = await c.spec.work({ api, or, machine, labels }, input);
    note({ did: c.spec.logged(result), machine });
    return result;
  } catch (e) {
    note({ [e instanceof RefusedError ? "refused" : "failed"]: e.message, machine });
    throw e;
  } finally {
    if (made && !keep) await revoke(made.token, options);
  }
}

/** Runs one request of a function that changes the app itself, not a repo. */
async function workAsApp(c, app, note, event, options) {
  try {
    const input = c.spec.read(event), { jwt } = await signIn(await app());
    const result = await c.spec.work({ api: (method, path, body) => request(jwt, method, path, body, options), or, org: c.org }, input);
    note({ did: result });
    return result;
  } catch (e) {
    note({ [e instanceof RefusedError ? "refused" : "failed"]: e.message });
    throw e;
  }
}

/**
 * A refusal is an answer: the function did its job. Thrown, it would count as an error
 * in AWS and set off the alarm that means something is broken.
 */
export const answer = (...request) => run(...request).catch((e) => {
  if (e instanceof RefusedError) return { refused: e.message };
  throw e;
});

export const handler = (event, context) => answer(event, process.env, { alias: context?.invokedFunctionArn?.split(":")[7] });
