import assert from "node:assert/strict";
import { test } from "node:test";
import { FUNCTIONS } from "../src/functions.mjs";
import { answer, run } from "../src/index.mjs";
import { world } from "./world.mjs";

const env = (name, more) => ({ FUNCTION: name, ORG: "acme", APP_ID: "123", KEYS: "old,new", ...more });
const all = FUNCTIONS.change_settings.permissions;
const gives = (what) => Object.entries(FUNCTIONS).filter(([, f]) => f.gives === what);

test("each token holds its function's permissions and nothing else", async () => {
  for (const [name, { permissions }] of gives("token")) {
    const w = world({ permissions: { ...all, organization_self_hosted_runners: "write", pull_requests: "write", issues: "write" } });
    const made = await run({}, env(name), w.options);
    assert.deepEqual(made.permissions, { metadata: "read", ...permissions });
    assert.deepEqual(w.tokens.get(made.token).permissions, made.permissions);
  }
});

test("only change_settings gives a token that can write, but for one that only has runners", () => {
  assert.deepEqual(FUNCTIONS.manage_runners.permissions, { organization_self_hosted_runners: "write" });
  for (const [name, { permissions }] of gives("token")) {
    if (!["change_settings", "manage_runners"].includes(name)) assert.ok(Object.values(permissions).every((level) => level === "read"), name);
  }
});

test("a request can't choose permissions, repos or the function", async () => {
  for (const event of [{ permissions: { contents: "write" } }, { repositories: ["x"] }, { FUNCTION: "change_settings" }, { function: "change_settings" }]) {
    const w = world({ permissions: all });
    await assert.rejects(run(event, env("read_settings"), w.options), /takes no settings/);
    assert.equal(w.requests.length, 0);
  }
});

test("a function that does the work never gives a token, whatever it answers", async () => {
  for (const [name, { permissions, as }] of gives("work")) {
    const w = world({ permissions });
    await assert.rejects(run({}, env(name), w.options), as === "app" ? /url must be/ : /repository must be/);
    assert.equal(w.requests.length, 0);
  }
});

test("a function kept to some repos gives a token for those only", async () => {
  const w = world({ permissions: all });
  const made = await run({}, env("change_settings", { REPOSITORIES: "one, two" }), w.options);
  assert.deepEqual(w.tokens.get(made.token).repositories, ["one", "two"]);
});

test("the sign-in is short and names the app", async () => {
  const w = world({ permissions: all });
  await run({}, env("read_settings"), w.options);
  assert.equal(w.claims.iss, "123");
  assert.ok(w.claims.exp - w.claims.iat <= 600);
});

test("the newest key that is loaded signs", async () => {
  const both = world({ permissions: all, states: { old: "Enabled", new: "Enabled" } });
  await run({}, env("read_settings"), both.options);
  assert.deepEqual(both.signedWith, ["new"]);
  const waiting = world({ permissions: all, states: { old: "Enabled", new: "PendingImport" } });
  await run({}, env("read_settings"), waiting.options);
  assert.deepEqual(waiting.signedWith, ["old"]);
});

test("no token is ever logged", async () => {
  const w = world({ permissions: all });
  const { token } = await run({}, env("read_settings"), w.options);
  assert.equal(w.logs.length, 1);
  assert.ok(!w.logs.join().includes(token));
});

test("a token with more than was asked for is thrown away", async () => {
  const w = world({ permissions: all, generous: true });
  await assert.rejects(run({}, env("read_settings"), w.options), /more than was asked for: secrets: write/);
  assert.equal(w.tokens.size, 0);
});

test("errors say what to do", async () => {
  const go = (options, more) => run({}, env("read_settings", more), world({ permissions: all, ...options }).options);
  await assert.rejects(go({ installed: false }), /isn't installed on acme.*settings\/installations/);
  await assert.rejects(go({ suspended: true }), /is suspended/);
  await assert.rejects(go({}, { APP_ID: "9" }), /doesn't accept this key/);
  await assert.rejects(go({ permissions: { ...all, members: undefined } }), /lacks these permissions on acme: members: read/);
  await assert.rejects(go({ states: { new: "PendingImport" } }), /import-key/);
});

test("a refusal is an answer, so only a real failure counts as an error in AWS", async () => {
  assert.deepEqual(await answer({ x: 1 }, env("read_settings"), world({ permissions: all }).options), { refused: "read_settings takes no settings, and got x" });
  const { permissions } = FUNCTIONS.open_pull_request;
  assert.match((await answer({ repository: "web", branch: "main" }, env("open_pull_request"), world({ permissions }).options)).refused, /branch must be/);
  await assert.rejects(answer({ repository: "web", close: 1, body: "x" }, env("open_pull_request"), world({ permissions, installed: false }).options), /isn't installed/);
  await assert.rejects(answer({ check: true }, env("read_settings"), world({ permissions: all, installed: false }).options), /isn't installed/);
});

test("a read is tried again when GitHub has a problem, a write isn't", async () => {
  const w = world({ permissions: all });
  w.fail = [502, 503];
  await run({}, env("read_settings"), w.options);
  assert.equal(w.requests.filter((r) => r.path.endsWith("/installation")).length, 3);
  const down = world({ permissions: all });
  down.fail = [502, 502, 502];
  await assert.rejects(run({}, env("read_settings"), down.options), /502/);
  assert.equal(down.requests.length, 3);
  const mint = world({ permissions: all }), fetch = mint.fetch;
  mint.options.fetch = async (url, init) => { if (init.method === "POST") mint.fail = [502]; return fetch(url, init); };
  await assert.rejects(run({}, env("read_settings"), mint.options), /502/);
  assert.equal(mint.requests.filter((r) => r.method === "POST").length, 1);
});

test("a check proves the path, gives no token and leaves none behind", async () => {
  const w = world({ permissions: all });
  const result = await run({ check: true }, env("change_settings"), w.options);
  assert.deepEqual(result, { ok: true });
  assert.equal(w.tokens.size, 0);
  assert.ok(w.requests.some((r) => r.path.startsWith("/installation/repositories")));
});

test("the hourly check fails without a key, and the first deploy doesn't", async () => {
  const empty = () => world({ permissions: all, states: { new: "PendingImport" } });
  await assert.rejects(run({ check: true }, env("read_settings"), empty().options), /import-key/);
  assert.deepEqual(await run({ check: true, deploy: true }, env("read_settings"), empty().options), { ok: true, waiting: "key" });
  assert.deepEqual(await run({ check: true, deploy: true }, env("read_settings", { APP_ID: "" }), world().options), { ok: true, waiting: "app" });
  await assert.rejects(run({}, env("read_settings", { APP_ID: "" }), world().options), /no GitHub app yet/);
});

test("a deploy check waits for a new role, and still fails when the app is broken", async () => {
  const w = world({ permissions: all });
  w.deny = 2;
  assert.deepEqual(await run({ check: true, deploy: true }, env("read_settings"), w.options), { ok: true });
  assert.equal(w.waited, 10_000);
  await assert.rejects(run({ check: true, deploy: true }, env("read_settings"), world({ permissions: all, installed: false }).options), /isn't installed/);
});

test("removing the function checks nothing", async () => {
  const w = world();
  assert.deepEqual(await run({ check: true, deploy: true, tf: { action: "delete" } }, env("read_settings"), w.options), { ok: true });
  assert.equal(w.requests.length, 0);
});

// ---- set_webhook

const HOOK = { url: "https://abcdefghij0123456789.lambda-url.us-west-2.on.aws/", secret: "s".repeat(40) };

test("points the app's webhook at a function, once, and never says its secret", async () => {
  const w = world(), set = (more) => run({ ...HOOK, ...more }, env("set_webhook"), w.options);
  assert.deepEqual(await set(), { url: HOOK.url, changed: true, last_delivery: null, app: "acme-jumpstart" });
  assert.deepEqual(w.hook, { url: HOOK.url, secret: HOOK.secret, content_type: "json", insecure_ssl: "0" });
  w.deliveries = [{ delivered_at: "2026-12-30T12:00:00Z" }];
  assert.deepEqual(await set({ secret: "t".repeat(40) }), { url: HOOK.url, changed: false, last_delivery: "2026-12-30T12:00:00Z", app: "acme-jumpstart" });
  assert.equal(w.hook.secret, HOOK.secret);
  await set({ secret: "t".repeat(40), replace: true });
  assert.equal(w.hook.secret, "t".repeat(40));
  assert.equal(w.tokens.size, 0);
  assert.doesNotMatch(w.logs.join(), /ssss|tttt/);
});

test("a webhook goes to a Lambda function, and nowhere else", async () => {
  const w = world();
  for (const more of [{ url: "https://evil.example/" }, { url: "http://abcdefghij0123456789.lambda-url.us-west-2.on.aws/" }, { url: "https://abcdefghij0123456789.lambda-url.us-west-2.on.aws.evil.example/" }, { secret: "short" }, { insecure_ssl: "1" }]) {
    await assert.rejects(run({ ...HOOK, ...more }, env("set_webhook"), w.options), /url must be|secret must be|doesn't take/);
  }
  assert.equal(w.requests.length, 0);
  assert.deepEqual(await run({ check: true }, env("set_webhook"), w.options), { ok: true });
});
