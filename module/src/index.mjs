// The entry point of every function. FUNCTION says which one this copy is, and
// Terraform sets it: a request can't change it.
//
//   {}                             does the function's work
//   {"check": true}                proves the whole path works, and gives nothing
//   {"check": true, "deploy": true}  the same, before a new version takes over
import { FUNCTIONS } from "./functions.mjs";
import { installationToken, request, revoke } from "./github.mjs";
import { NotReadyError, signer } from "./key.mjs";

const list = (text) => (text ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function configuration(env) {
  const spec = FUNCTIONS[env.FUNCTION];
  if (!spec) throw new Error(`FUNCTION is ${env.FUNCTION}, which isn't one of ${Object.keys(FUNCTIONS).join(", ")}`);
  if (!env.ORG || !/^\d*$/.test(env.APP_ID ?? "") || !list(env.KEYS).length) throw new Error("ORG and KEYS have to be set, and APP_ID has to be a number");
  return { name: env.FUNCTION, spec, org: env.ORG, appId: env.APP_ID, keys: list(env.KEYS), repositories: list(env.REPOSITORIES) };
}

export async function run(event, env, { kms, wait = pause, log = console.log, ...options } = {}) {
  const c = configuration(env);
  const note = (what) => log(JSON.stringify({ function: c.name, org: c.org, ...what }));
  const token = async () => {
    if (!c.appId) throw new NotReadyError("app", "This has no GitHub app yet: set github.app_id.");
    return installationToken({
      org: c.org, appId: c.appId, sign: await signer(c.keys, kms), permissions: c.spec.permissions, repositories: c.repositories, wait, ...options,
    });
  };

  if (event?.check === true) {
    // Terraform ran this copy's last check when it removes the function.
    if (event.tf?.action === "delete") return { ok: true };
    for (let i = 1; ; i++) {
      try {
        const made = await token();
        await request(made.token, "GET", "/installation/repositories?per_page=1", undefined, { wait, ...options });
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

  const unknown = Object.keys(event ?? {});
  if (unknown.length) throw new Error(`${c.name} takes no settings, and got ${unknown.join(", ")}`);
  const made = await token();
  note({ gave: "token", expires_at: made.expires_at, permissions: made.permissions });
  return made;
}

export const handler = (event) => run(event, process.env);
