// A GitHub and a KMS that live in memory. The signature is checked for real.
import { createVerify, generateKeyPairSync, createSign } from "node:crypto";
import { missing } from "../src/github.mjs";

export function world({ permissions = {}, installed = true, suspended = false, states = { new: "Enabled" }, generous = false, repo, runners = [], hook = { url: "", content_type: "form", insecure_ssl: "0" } } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const w = { requests: [], tokens: new Map(), logs: [], signedWith: [], fail: [], deny: 0, waited: 0, hook, deliveries: [] };
  w.kms = {
    describe: async (id) => {
      if (w.deny-- > 0) throw Object.assign(new Error("not allowed yet"), { name: "AccessDeniedException" });
      return states[id];
    },
    sign: async (id, data) => { w.signedWith.push(id); return createSign("RSA-SHA256").update(data).sign(privateKey); },
  };
  const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });
  w.fetch = async (url, { method, headers, body }) => {
    const path = url.replace("https://api.github.com", ""), bearer = headers.Authorization.slice(7);
    w.requests.push({ method, path, body: body && JSON.parse(body) });
    if (w.fail.length) return answer(w.fail.shift(), { message: "Server Error" });
    const app = bearer.split(".").length === 3;
    if (app) {
      const [head, claims, signature] = bearer.split(".");
      if (!createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(publicKey, signature, "base64url")) return answer(401, { message: "Bad credentials" });
      w.claims = JSON.parse(Buffer.from(claims, "base64url"));
      if (w.claims.iss !== "123") return answer(401, { message: "Integration not found" });
    } else if (!w.tokens.has(bearer)) return answer(401, { message: "Bad credentials" });
    if (app && method === "GET" && path === "/orgs/acme/installation") {
      return installed ? answer(200, { id: 7, app_slug: "acme-jumpstart", permissions, html_url: "https://github.com/organizations/acme/settings/installations/7", suspended_at: suspended ? "2026-01-01" : null }) : answer(404, { message: "Not Found" });
    }
    if (app && method === "POST" && path === "/app/installations/7/access_tokens") {
      const asked = JSON.parse(body);
      if (missing(asked.permissions, permissions).length) return answer(422, { message: "The permissions requested are not granted to this installation." });
      const token = `ghs_${w.tokens.size + 1}`;
      const made = { permissions: { metadata: "read", ...asked.permissions, ...(generous ? { secrets: "write" } : {}) }, repositories: asked.repositories };
      w.tokens.set(token, made);
      return answer(201, { token, expires_at: "2026-12-30T06:00:00Z", permissions: made.permissions });
    }
    if (app && path === "/app/hook/config" && !w.hook) return answer(404, { message: "Not Found" });
    if (app && path === "/app/hook/config") { if (method === "PATCH") Object.assign(w.hook, JSON.parse(body)); return answer(200, { ...w.hook, secret: w.hook.secret && "********" }); }
    if (app && method === "GET" && path === "/app/hook/deliveries?per_page=1") return answer(200, w.deliveries.slice(0, 1));
    if (app && method === "GET" && path === "/app") return answer(200, { slug: "acme-jumpstart" });
    if (!app && method === "GET" && path.startsWith("/installation/repositories")) return answer(200, { total_count: 1 });
    if (!app && method === "GET" && path.startsWith("/orgs/acme/actions/runners?")) return w.tokens.get(bearer).permissions.organization_self_hosted_runners ? answer(200, { total_count: 0, runners: [] }) : answer(403, { message: "Resource not accessible by integration" });
    if (!app && path.startsWith("/orgs/acme/actions/runners/")) {
      const last = path.split("/").at(-1), found = runners.find((r) => String(r.id) === last), may = w.tokens.get(bearer).permissions.organization_self_hosted_runners;
      if (!may || (method !== "GET" && may !== "write")) return answer(403, { message: "Resource not accessible by integration" });
      if (last === "generate-jitconfig") { const { name, labels } = JSON.parse(body); runners.push({ id: 50 + runners.length, name, labels }); return answer(201, { runner: runners.at(-1), encoded_jit_config: "SETUP" }); }
      if (!found) return answer(404, { message: "Not Found" });
      if (method === "GET") return answer(200, found);
      if (found.busy) return answer(422, { message: "Runner is currently running a job and cannot be deleted." });
      runners.splice(runners.indexOf(found), 1);
      return answer(204);
    }
    if (!app && method === "DELETE" && path === "/installation/token") { w.tokens.delete(bearer); return answer(204); }
    if (!app && repo && path.startsWith(`/repos/acme/${repo.name}`) && w.tokens.get(bearer).repositories?.includes(repo.name)) return answer(...repo.answer(method, path.slice(`/repos/acme/${repo.name}`.length), body && JSON.parse(body), w.tokens.get(bearer).permissions));
    return answer(404, { message: `No ${method} ${path} here` });
  };
  w.options = { kms: w.kms, fetch: w.fetch, wait: async (ms) => { w.waited += ms; }, log: (line) => w.logs.push(line) };
  return w;
}
