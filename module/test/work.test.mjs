// The functions that do the work themselves, against a repo that lives in memory.
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { beforeEach, test } from "node:test";
import { run } from "../src/index.mjs";
import { repo } from "./repo.mjs";
import { world } from "./world.mjs";

const PLAN = (v, more = "") => `jobs:\n  plan:\n    uses: jumpstartsf/reusable-workflows/.github/workflows/terraform-plan.yml@${v}\n${more}`;
const WORKFLOW = ".github/workflows/plan.yml", CONFIG = "infra/jumpstart.yaml";
let r, w, main;

beforeEach(() => {
  r = repo();
  main = r.commit({ [CONFIG]: "a: 1\n", [WORKFLOW]: PLAN("v1.0.0"), "old.txt": "x" });
  r.refs.set("heads/main", main);
  w = world({ permissions: { contents: "write", pull_requests: "write", workflows: "write", members: "write", actions: "read", deployments: "write" }, repo: r });
});
const call = (name, event, env = {}) => run(event, { FUNCTION: name, ORG: "acme", APP_ID: "123", KEYS: "new", ...env }, w.options);
const open = (more) => call("open_pull_request", { repository: "infra", branch: "jumpstart/updates", commit: main, title: "Update", body: "Why", files: [{ path: CONFIG, content: "a: 2\n" }], ...more });
const tag = (more) => call("tag_release", { repository: "infra", tag: "v1.0.0", commit: main, ...more });
const nothing = () => assert.deepEqual(r.posts, []);
const spent = () => assert.equal(w.tokens.size, 0, "the token ends with the request");

// ---- open_pull_request

test("opens a pull request with exactly these files", async () => {
  const made = await open({ files: [{ path: CONFIG, content: "a: 2\n" }, { path: "web/Dockerfile", content: "FROM b" }], labels: ["Security"] });
  assert.deepEqual(made, { number: 1, url: "https://github.com/acme/infra/pull/1", commit: r.refs.get("heads/jumpstart/updates"), opened: true });
  assert.deepEqual(r.files(made.commit), { [CONFIG]: "a: 2\n", [WORKFLOW]: PLAN("v1.0.0"), "old.txt": "x", "web/Dockerfile": "FROM b" });
  assert.equal(r.refs.get("heads/main"), main);
  assert.ok(r.posts.includes("POST /issues/1/labels"));
  spent();
});

test("brings its own one up to date, and closes the one it replaces", async () => {
  await open({ branch: "jumpstart/security-updates" });
  await open();
  const again = await open({ title: "Newer", files: [{ path: CONFIG, content: "a: 3\n" }], replaces: 1 });
  assert.deepEqual([again.number, again.opened, r.pulls[1].title, r.pulls[0].state], [2, false, "Newer", "closed"]);
  assert.equal(r.files(again.commit)[CONFIG], "a: 3\n");
});

test("asks teams for a review once, and opens it anyway when GitHub won't ask them", async () => {
  const review = { labels: ["access-request"], review_teams: ["team-security"] };
  assert.equal((await open(review)).asked, true);
  assert.deepEqual(r.pulls[0].asked, ["team-security"]);
  r.posts = [];
  const again = await open({ ...review, title: "Newer" });
  assert.deepEqual([again.opened, "asked" in again, r.posts.some((p) => p.endsWith("requested_reviewers"))], [false, false, false]);
  const other = await open({ branch: "jumpstart/other", review_teams: ["team-gone"] });
  assert.deepEqual([other.opened, other.asked], [true, false]);
  assert.match(other.why_not_asked, /422/);
  spent();
});

test("leaves a branch someone pushed to, and someone else's pull request", async () => {
  await open();
  r.refs.set("heads/jumpstart/updates", r.commit({ [CONFIG]: "mine" }, { on: [r.refs.get("heads/jumpstart/updates")] }));
  r.posts = [];
  await assert.rejects(open(), /Someone else pushed to jumpstart\/updates/);
  nothing();
  r.refs.set("heads/dan", r.commit({ x: "1" }, { on: [main] }));
  r.pull({ head: "dan" }, "dan");
  await open({ branch: "jumpstart/other", replaces: 2 });
  assert.equal(r.pulls[1].state, "open");
  spent();
});

test("opens a new one when the old one's branch was deleted", async () => {
  await open();
  r.refs.delete("heads/jumpstart/updates");
  const again = await open();
  assert.deepEqual([again.number, again.opened, r.pulls[0].state, r.pulls[1].state], [2, true, "closed", "open"]);
  spent();
});

test("closes one of its own, says why, and does it once", async () => {
  await open();
  const close = (number, more) => call("open_pull_request", { repository: "infra", close: number, body: "Not needed any more.", ...more });
  r.posts = [];
  assert.deepEqual(await close(1), { number: 1, url: "https://github.com/acme/infra/pull/1", closed: true });
  assert.deepEqual([r.pulls[0].state, r.posts], ["closed", ["POST /issues/1/comments", "PATCH /pulls/1"]]);
  assert.equal((await close(1)).closed, false);

  r.refs.set("heads/dan", r.commit({ x: "1" }, { on: [main] }));
  r.pull({ head: "dan" }, "dan");
  await open({ branch: "jumpstart/other" });
  r.refs.set("heads/jumpstart/other", r.commit({ [CONFIG]: "mine" }, { on: [r.refs.get("heads/jumpstart/other")] }));
  r.posts = [];
  await assert.rejects(close(2), /isn't a pull request this opened/);
  await assert.rejects(close(3), /Someone else pushed to #3/);
  await assert.rejects(close(9), /isn't a pull request this opened/);
  await assert.rejects(close(3, { files: [] }), /doesn't take files/);
  nothing();
  spent();
});

test("in a workflow, only the release of Jumpstart's workflows may change, to a newer one", async () => {
  const at = (content, path = WORKFLOW) => open({ files: [{ path, content }] });
  for (const [content, path] of [[PLAN("v1.1.0", "  steal:\n    runs-on: x\n")], [PLAN("main")], [PLAN("v1.1.0").replace("jumpstartsf", "evil")], [PLAN("v1.1.0").replace("terraform-plan", "other")], [PLAN("v0.9.0")], [PLAN("v1")], [PLAN("v2.0.0")], [PLAN("v1.1.0"), ".github/workflows/new.yml"]]) {
    await assert.rejects(at(content, path), /only Jumpstart's releases may change, to newer ones/);
  }
  nothing();
  const { commit } = await at(PLAN("v1.1.0"));
  assert.equal(r.files(commit)[WORKFLOW], PLAN("v1.1.0"));
  spent();
});

test("changes only what keeps a repo up to date", async () => {
  const MODULE = (v, more = "") => `module "x" {\n  source = "git::https://github.com/jumpstartsf/modules.git//modules/config?ref=${v}"\n${more}}\n`;
  const PACKAGE = (more) => JSON.stringify({ name: "web", scripts: { test: "vitest" }, dependencies: { vite: "^7.1.0", here: "workspace:*" }, ...more });
  main = r.commit({ "infra/main.tf": MODULE("v1.0.0"), "package.json": PACKAGE(), "run.sh": "true" }, { on: [main] });
  r.refs.set("heads/main", main);
  const send = (path, content) => open({ commit: main, files: [{ path, content }] });
  for (const [path, content] of [
    ["run.sh", "false"], ["new.sh", ""], [".github/actions/x/action.yml", "x"], [".github/Dockerfile", "x"], [".github/workflows/a/package-lock.json", "{}"], [".npmrc", "x"], ["pyproject.toml", "x"], ["Dockerfile/run.sh", "x"],
    ["infra/main.tf", MODULE("v1.1.0", '  name = "x"\n')], ["infra/main.tf", MODULE("v1.1.0").replace("jumpstartsf", "evil")], ["infra/main.tf", MODULE("v0.9.0")], ["infra/new.tf", MODULE("v1.1.0")],
    ["package.json", PACKAGE({ scripts: { test: "evil" } })], ["package.json", PACKAGE({ dependencies: { vite: "^7.1.0", here: "workspace:*", evil: "1.0.0" } })], ["package.json", PACKAGE({ dependencies: { vite: "git+https://evil.example/x", here: "workspace:*" } })],
    ["package.json", PACKAGE({ devDependencies: { vite: "7.2.0" } })], ["package.json", "{"], ["web/package.json", PACKAGE()],
  ]) await assert.rejects(send(path, content), { name: "RefusedError" }, `${path} ${content}`);
  nothing();
  for (const [path, content] of [
    ["infra/main.tf", MODULE("v1.2.3")], ["package.json", PACKAGE({ dependencies: { vite: "^7.2.0", here: "workspace:*" } })], ["web/pnpm-lock.yaml", "x"], ["go.sum", "x"], ["api.Dockerfile", "x"], ["infra/access-reviews/2026-q4.md", "x"],
  ]) assert.equal(r.files((await send(path, content)).commit)[path], content);
  spent();
});

test("asks for the right to change workflows only when it does", async () => {
  const asked = () => w.requests.findLast((q) => q.path.endsWith("/access_tokens")).body;
  await open();
  assert.deepEqual(asked(), { permissions: { contents: "write", pull_requests: "write" }, repositories: ["infra"] });
  await open({ branch: "jumpstart/w", files: [{ path: WORKFLOW, content: PLAN("v1.1.0") }] });
  assert.equal(asked().permissions.workflows, "write");
});

test("builds only on main", async () => {
  const other = r.commit({ x: "1" }, { on: [main] });
  await assert.rejects(open({ commit: other }), /isn't on main/);
  await assert.rejects(open({ commit: "f".repeat(40) }), /isn't on main/);
  await assert.rejects(open({ files: [{ path: CONFIG, content: "a: 1\n" }] }), /changes nothing/);
  assert.equal(r.pulls.length, 0);
});

test("refuses what it doesn't take, before it signs in", async () => {
  const bad = [
    { branch: "main" }, { branch: "jumpstart" }, { branch: "jumpstart/../main" }, { branch: "jumpstart/a..b" }, { branch: "jumpstart//a" }, { branch: "refs/heads/main" },
    { files: [] }, { files: [{ path: "../x", content: "" }] }, { files: [{ path: "/x", content: "" }] }, { files: [{ path: ".git/config", content: "" }] }, { files: [{ path: "a", content: "", mode: "120000" }] }, { files: [{ path: "a", content: null }] },
    { files: [{ path: "a", content: "1" }, { path: "a", content: "2" }] }, { repository: "acme/infra" }, { repository: ".." }, { commit: "main" }, { labels: ["bug"] }, { review_teams: ["acme/admins"] }, { review_teams: "admins" }, { merge: true }, { base: "release" }, { permissions: { administration: "write" } },
  ];
  for (const more of bad) await assert.rejects(open(more), { name: "RefusedError" }, JSON.stringify(more));
  assert.equal(w.requests.length, 0);
});

test("works only on the repos it was given", async () => {
  await assert.rejects(call("open_pull_request", { repository: "infra", branch: "jumpstart/x", commit: main, title: "x", body: "x", files: [{ path: "a", content: "b" }] }, { REPOSITORIES: "other" }), /isn't allowed to work on infra/);
  assert.equal(w.requests.length, 0);
});

test("the log says what it did, and never the token or the files", async () => {
  await open({ files: [{ path: "go.sum", content: "contents of a" }] });
  await assert.rejects(open({ commit: "f".repeat(40) }));
  assert.match(w.logs[0], /"did":\{"number":1/);
  assert.match(w.logs[1], /"refused":".*isn't on main/);
  assert.doesNotMatch(w.logs.join(), /ghs_|contents of a/);
});

// ---- merge_pull_request

const BOT = "acme-jumpstart[bot]";
const update = (more) => open({ files: [{ path: WORKFLOW, content: PLAN("v1.1.0") }], ...more });
const merge = (more) => call("merge_pull_request", { repository: "infra", number: 1, commit: r.refs.get("heads/jumpstart/updates"), ...more });

test("merges what it opened once every check has passed, and once", async () => {
  await update();
  r.posts = [];
  assert.deepEqual(await merge(), { number: 1, url: "https://github.com/acme/infra/pull/1", merged: true });
  assert.deepEqual(r.posts, ["PUT /pulls/1/merge"]);
  assert.equal((await merge()).merged, true);
  assert.equal(r.posts.length, 1);
  spent();
});

test("waits for checks, and gets the newest main first", async () => {
  await update();
  r.posts = [];
  for (const [runs, state, why] of [[[], "clean", /Nothing has checked/], [["completed", "queued"], "clean", /still running/], [["completed"], "unknown", /still working out/]]) {
    Object.assign(r, { runs, state });
    const { merged, waiting } = await merge();
    assert.equal(merged, false);
    assert.match(waiting, why);
  }
  nothing();
  r.state = "behind";
  assert.match((await merge()).waiting, /newest main first/);
  assert.deepEqual(r.posts, ["PUT /pulls/1/update-branch"]);
  spent();
});

test("waits while GitHub hasn't noticed yet that the last check passed", async () => {
  await update();
  r.posts = [];
  r.state = "blocked";
  const at = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();
  r.runs = [{ status: "completed", updated_at: at(600) }, { status: "completed", updated_at: at(3) }];
  assert.match((await merge()).waiting, /only just passed/);
  r.runs = [{ status: "completed", updated_at: at(600) }];
  await assert.rejects(merge(), /needs a review/);
  r.runs = [{ status: "completed", updated_at: at(3), conclusion: "failure" }];
  await assert.rejects(merge(), /a check failed/);
  nothing();
});

test("merges nothing else", async () => {
  const mine = r.commit({ x: "1" }, { on: [main] });
  r.refs.set("heads/dan", mine);
  r.pull({ head: "dan" }, "dan");
  r.refs.set("heads/feature", r.commit({ x: "2" }, { on: [main], by: BOT }));
  r.pull({ head: "feature" });
  await update();
  const latest = r.refs.get("heads/jumpstart/updates");
  r.posts = [];
  await assert.rejects(merge({ number: 1, commit: mine }), /isn't a pull request this opened/);
  await assert.rejects(merge({ number: 9 }), /isn't a pull request this opened/);
  await assert.rejects(merge({ number: 2, commit: r.refs.get("heads/feature") }), /isn't from a branch in jumpstart/);
  await assert.rejects(merge({ number: 3, commit: main }), /isn't the latest commit/);
  for (const [state, why] of [["dirty", /conflicts with main/], ["unstable", /a check failed/], ["blocked", /needs a review/]]) {
    r.state = state;
    await assert.rejects(merge({ number: 3 }), why);
  }
  r.state = "clean";
  // Someone else's commit, also one that only claims to be the app's.
  for (const more of [{}, { by: BOT, forged: "unsigned" }, { by: BOT, forged: "signed by another" }]) {
    r.refs.set("heads/jumpstart/updates", r.commit({ x: "3" }, { on: [latest], ...more }));
    await assert.rejects(merge({ number: 3 }), /Someone else pushed/);
  }
  r.refs.set("heads/jumpstart/updates", latest);
  r.pulls[2].draft = true;
  await assert.rejects(merge({ number: 3 }), /is a draft/);
  r.pulls[2].base.ref = "other";
  r.pulls[2].draft = false;
  await assert.rejects(merge({ number: 3 }), /isn't from a branch/);
  nothing();
  spent();
});

test("leaves everything but a newer release to a person", async () => {
  for (const [path, content] of [[CONFIG, "a: 2\n"], ["package-lock.json", "{}"], ["Dockerfile", "FROM x"]]) {
    await open({ files: [{ path: WORKFLOW, content: PLAN("v1.1.0") }, { path, content }] });
    r.posts = [];
    await assert.rejects(merge(), /can't merge: .* so a person merges it/);
    nothing();
  }
  // Whatever got onto the branch, it is what main would get that counts.
  for (const files of [{ [WORKFLOW]: PLAN("v1.1.0", "  steal:\n") }, { [WORKFLOW]: PLAN("v0.1.0") }, { "old.txt": "y" }, { "infra/x.tf": "x" }, {}]) {
    r.refs.set("heads/jumpstart/updates", r.commit(files, { on: [main], by: BOT }));
    await assert.rejects(merge(), /can't merge: .* so a person merges it/);
  }
  nothing();
  spent();
});

// ---- tag_release

const released = async (n = "v1.0.0") => { await tag({ tag: n }); r.posts = []; };

test("tags a commit on main and publishes it", async () => {
  await released();
  const next = r.commit({ x: "1" }, { on: [main] }), newest = r.commit({ x: "2" }, { on: [next] });
  r.refs.set("heads/main", newest);
  assert.deepEqual(await tag({ tag: "v1.1.0", commit: next }), { tag: "v1.1.0", commit: next, url: "https://github.com/acme/infra/releases/tag/v1.1.0", tagged: true });
  assert.equal(r.refs.get("tags/v1.1.0"), next);
  assert.equal(r.releases[1].previous_tag_name, "v1.0.0");
  assert.equal(r.refs.has("tags/v1"), false);
  spent();
});

test("says which commit to release when GitHub won't tag an older one", async () => {
  r.refs.set("heads/main", r.commit({ ".github/workflows/ci.yml": "2" }, { on: [main] }));
  r.stale = [main];
  await assert.rejects(tag(), /Release the latest commit of main/);
  r.refs.set("heads/main", main);
  await assert.rejects(tag(), /403/); // the latest commit: something else is wrong
});

test("moves the major tag when asked", async () => {
  await tag({ move_major: true });
  const next = r.commit({ x: "1" }, { on: [main] });
  r.refs.set("heads/main", next);
  await tag({ tag: "v1.1.0", commit: next, move_major: true });
  assert.deepEqual([r.refs.get("tags/v1"), r.refs.get("tags/v1.0.0")], [next, main]);
});

test("finishes a release that was cut off, and never moves one", async () => {
  r.refs.set("tags/v1.0.0", main);
  assert.equal((await tag()).tagged, false);
  assert.equal(r.releases.length, 1);
  await tag();
  assert.equal(r.releases.length, 1);
  const next = r.commit({ x: "1" }, { on: [main] });
  r.refs.set("heads/main", next);
  await assert.rejects(tag({ commit: next }), /already exists, at another commit/);
  await assert.rejects(tag({ tag: "v0.9.0" }), /v1.0.0 is newer than v0.9.0/);
});

test("refuses a commit that isn't on main", async () => {
  await assert.rejects(tag({ commit: r.commit({ x: "1" }, { on: [main] }) }), /isn't on main, and no hotfix/);
  nothing();
  spent();
});

/** v1.0.0 is out, main has moved on, and a pull request fixes the release. */
async function hotfix({ from = main, approve = true } = {}) {
  await released();
  r.refs.set("heads/main", r.commit({ next: "1" }, { on: [main] }));
  const fix = r.commit({ fix: "1" }, { on: [from === "main" ? r.refs.get("heads/main") : from], by: "dan" });
  r.refs.set("heads/fix", fix);
  const number = r.pull({ head: "fix" }, "dan");
  r.rights = { kim: "admin", lee: "write", dan: "admin" };
  if (approve) r.reviews[number] = [{ user: { login: "kim" }, state: "APPROVED", commit_id: fix }];
  return { tag: "v1.0.1", commit: fix, hotfix: number, message: "Hotfix v1.0.1\n\nHotfix-Of: v1.0.0" };
}

test("tags an approved hotfix, with its message", async () => {
  const event = await hotfix();
  await tag(event);
  const made = r.objects.get(r.refs.get("tags/v1.0.1"));
  assert.deepEqual([made.object, made.message], [event.commit, event.message]);
  // Again, after a run that was cut off: the tag is one with a message now.
  r.releases = [];
  assert.equal((await tag(event)).tagged, false);
});

test("a hotfix needs the approvals main asks for", async () => {
  const event = await hotfix({ approve: false }), by = (login, more) => ({ user: { login }, state: "APPROVED", commit_id: event.commit, ...more });
  for (const reviews of [[], [by("dan")], [by("lee")], [by("eve")], [by("kim", { commit_id: main })], [by("kim"), by("kim", { state: "DISMISSED" })]]) {
    r.reviews[1] = reviews;
    await assert.rejects(tag(event), /needs 1 approval/, JSON.stringify(reviews));
  }
  r.reviews[1] = [by("kim"), by("lee", { state: "CHANGES_REQUESTED" })];
  await assert.rejects(tag(event), /asked for changes/);
  nothing();
  r.approvals = 0;
  assert.equal((await tag(event)).tagged, true);
});

test("a hotfix is the latest release plus the fix, and nothing else", async () => {
  await assert.rejects(hotfix({ from: "main" }).then(tag), /plus the fix, and nothing else from main/);
  const event = { tag: "v1.0.1", commit: r.commit({ y: "1" }, { on: [main] }), hotfix: 1 };
  await assert.rejects(tag(event), /isn't a pull request to main with/);
  Object.assign(r.pulls[0], { draft: true });
  await assert.rejects(tag({ ...event, commit: r.pulls[0].head.sha }), /isn't a pull request to main with/);
  Object.assign(r.pulls[0], { draft: false });
  await assert.rejects(tag({ ...event, commit: r.pulls[0].head.sha, tag: "v1.1.0" }), /next patch of the latest release, v1.0.0/);
  nothing();
});

test("a hotfix needs an author GitHub knows for each commit", async () => {
  const event = await hotfix();
  for (const who of [{ by: undefined }, { by: null }]) {
    Object.assign(r.objects.get(event.commit), who);
    await assert.rejects(tag(event), /doesn't know who wrote/);
  }
  nothing();
});

test("a job releases only the repo it runs in", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 }), stranger = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url"), now = Date.now() / 1000;
  const job = (more = {}, { key = privateKey, head = {} } = {}) => {
    const text = `${part({ alg: "RS256", kid: "k1", ...head })}.${part({ iss: "https://token.actions.githubusercontent.com", aud: "github-access-app", exp: now + 300, nbf: now - 300, repository: "acme/infra", run_id: "7", actor: "dan", ...more })}`;
    return `${text}.${createSign("RSA-SHA256").update(text).sign(key, "base64url")}`;
  };
  const github = w.options.fetch;
  w.options.fetch = async (url, init) => (url === "https://token.actions.githubusercontent.com/.well-known/jwks" ? { ok: true, json: async () => ({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1" }] }) } : github(url, init));
  const env = { JOB_REPOSITORIES: '{"infra":["infra"],"web":["web"],"deploy":["deploy","infra"]}' };
  const ask = (proof, more) => call("tag_release", { repository: "infra", tag: "v1.0.0", commit: main, proof, ...more }, env);
  for (const [proof, why] of [
    [job({ repository: "acme/web" }), /A job of acme\/web can't ask for infra/], [job({ repository: "evil/infra" }), /can't ask for infra/], [job({ aud: "sts.amazonaws.com" }), /must be a token for/], [job({ exp: now - 300 }), /hasn't run out/],
    [job({ iss: "https://evil.example" }), /must be a token/], [job({}, { key: stranger }), /didn't sign/], [job({}, { head: { alg: "none" } }), /didn't sign/], [job({}, { head: { kid: "k2" } }), /didn't sign/], ["a.b.c", /isn't a token/], ["x", /must be the job's own token/],
  ]) await assert.rejects(ask(proof), why);
  await assert.rejects(ask(job({ repository: "acme/other" }), { repository: "other" }), /No job may ask for this in other/);
  nothing();
  assert.equal(w.requests.length, 0, "it refuses before it signs in");
  assert.equal((await ask(job())).tagged, true);
  assert.equal((await ask(job({ repository: "acme/deploy" }))).commit, main, "Terraform lets it");
  assert.match(w.logs.at(-1), /"asked":\{"repository":"acme\/deploy","run":"7","by":"dan"\}/);
  assert.doesNotMatch(w.logs.join(), /eyJ/);
  spent();
});

test("a release takes only what it knows", async () => {
  for (const more of [{ tag: "v1" }, { tag: "v01.0.0" }, { tag: "1.0.0" }, { commit: "main" }, { hotfix: "1" }, { force: true }]) await assert.rejects(tag(more), { name: "RefusedError" }, JSON.stringify(more));
  assert.equal(w.requests.length, 0);
});

// ---- add_runner

test("a machine adds runners for its own labels, and gets no token that adds any", async () => {
  const runners = [
    { id: 1, name: "jumpstart-pc.laptop-00000001" }, { id: 2, name: "jumpstart-pc.desktop-00000002", busy: true }, { id: 3, name: "jumpstart-pc.desktop-00000003" },
    { id: 4, name: "jumpstart-mac-00000004" }, { id: 5, name: "someone's own" }, { id: 6, name: "jumpstart-gpu.desktop-00000006" },
  ];
  w = world({ permissions: { organization_self_hosted_runners: "write" }, runners });
  const ask = (event, alias = "machine-desktop") => run(event, { FUNCTION: "add_runner", ORG: "acme", APP_ID: "123", KEYS: "new", MACHINES: '{"desktop":["jumpstart-pc"],"laptop":["jumpstart-pc"]}' }, { ...w.options, alias });
  const one = { name: "jumpstart-pc.desktop-0123abcd", label: "jumpstart-pc" };

  for (const alias of ["live", "candidate", "machine-other", "machine-constructor", null]) await assert.rejects(ask(one, alias), /Only a machine on the list/, alias);
  assert.equal(w.requests.length, 0);
  for (const [event, why] of [
    [{ ...one, label: "ubuntu-latest" }, /may not run jobs for ubuntu-latest/], [{ ...one, name: "jumpstart-pc.laptop-0123abcd" }, /desktop's runners for/], [{ ...one, name: "jumpstart-gpu.desktop-0123abcd" }, /desktop's runners for/],
    [{ ...one, name: "x" }, /name must be/], [{ ...one, labels: ["ubuntu-latest"] }, /doesn't take labels/], [{ ...one, runner_group_id: 2 }, /doesn't take/], [{ name: one.name }, /label must be/], [{ remove: "3" }, /must be a number/], [{ remove: 3, ...one }, /doesn't take/],
    [{ remove: 1 }, /isn't one of desktop's/], [{ remove: 5 }, /isn't one of desktop's/], [{ remove: 6 }, /isn't one of desktop's/],
  ]) await assert.rejects(ask(event), why, JSON.stringify(event));
  assert.equal(runners.length, 6);

  const made = await ask(one);
  assert.deepEqual(made, { name: one.name, id: 56, config: "SETUP" });
  assert.deepEqual(runners[6].labels, ["jumpstart-pc"]);
  assert.deepEqual([await ask({ remove: 2 }), await ask({ remove: 3 }), await ask({ remove: 99 })].map((x) => x.removed), [false, true, true]);
  assert.equal(w.tokens.size, 0, "each token ends with its request");
  const given = await ask({});
  assert.deepEqual([given.permissions, given.bot], [{ metadata: "read", organization_self_hosted_runners: "read" }, undefined]);
  assert.equal(w.tokens.size, 1, "the machine keeps the one that lists runners");
  assert.doesNotMatch(w.logs.join(), /SETUP|ghs_/);
  assert.match(w.logs.at(-1), /"machine":"desktop"/);
});

// ---- move_waiting_jobs

const move = (more) => call("move_waiting_jobs", { repository: "infra", run: 7, ...more });

test("asks the repo's own workflow to move a waiting run, and can't start anything else", async () => {
  r.waiting.set(7, {});
  assert.deepEqual(await move(), { run: 7, url: "https://github.com/acme/infra/actions/runs/7", asked: true });
  assert.deepEqual(r.posts, ["POST /deployments"]);
  const [{ ref, task, environment, payload, auto_merge }] = r.deployments;
  assert.deepEqual({ ref, task, environment, payload, auto_merge }, { ref: "main", task: "jumpstart-runner-fallback", environment: "runner-fallback", payload: { run_id: 7 }, auto_merge: false });
  for (const more of [{ task: "deploy" }, { ref: "other" }, { payload: {} }]) await assert.rejects(move(more), /doesn't take/);
  assert.equal(r.posts.length, 1);
  spent();
});

test("leaves a run that is over, or that moved already", async () => {
  r.waiting.set(7, { status: "completed" }).set(8, { run_attempt: 2 });
  for (const run of [7, 8]) assert.equal((await move({ run })).asked, false);
  await assert.rejects(move({ run: 9 }), /There is no run 9/);
  await assert.rejects(move({ run: "7" }), /run must be a number/);
  nothing();
});
