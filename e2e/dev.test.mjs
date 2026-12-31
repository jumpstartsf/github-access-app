// The dev copy against the real GitHub and AWS. It changes only the two test repos
// and the test team, and puts back what it changes.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { aws, github, invoke, machine, OFF_LIMITS, ORG, REPO, TEAM } from "./lib.mjs";

const REFUSED = [403, 404];
let read, change;

before(async () => {
  const [r, c] = await Promise.all([invoke("plan", "read-settings"), invoke("apply", "change-settings")]);
  assert.ok(r.body?.token, `read-settings gave no token: ${r.error ?? "AWS refused the call"}`);
  assert.ok(c.body?.token, `change-settings gave no token: ${c.error ?? "AWS refused the call"}`);
  [read, change] = [r.body.token, c.body.token];
});
after(async () => {
  await Promise.all([read, change].filter(Boolean).map((token) => github(token, "DELETE", "/installation/token")));
});

test("read-settings reads the org's settings and the test repo", async () => {
  for (const path of [`/orgs/${ORG}/members`, `/orgs/${ORG}/teams/${TEAM}`, `/repos/${ORG}/${REPO}/rulesets`, `/repos/${ORG}/${REPO}/environments`, `/repos/${ORG}/${REPO}/actions/variables`]) {
    assert.equal((await github(read, "GET", path)).status, 200, path);
  }
});

// What Terraform compares for a repo. GitHub leaves out what a token may not see, and a plan
// would then show a change that isn't one.
const COMPARED = ["name", "description", "homepage", "visibility", "archived", "topics", "is_template", "default_branch", "has_issues", "has_projects", "has_wiki",
  "has_discussions", "allow_merge_commit", "allow_squash_merge", "allow_rebase_merge", "allow_auto_merge", "allow_update_branch", "delete_branch_on_merge",
  "squash_merge_commit_title", "squash_merge_commit_message", "merge_commit_title", "merge_commit_message", "web_commit_signoff_required"];

test("read-settings sees a repo's settings as change-settings does, and no code", async () => {
  const [seen, all] = (await Promise.all([read, change].map((token) => github(token, "GET", `/repos/${ORG}/${REPO}`)))).map((r) => Object.fromEntries(COMPARED.map((k) => [k, r.body[k]])));
  assert.deepEqual(seen, all);
  for (const path of ["contents/", "git/ref/heads/main", "commits"]) assert.ok(REFUSED.includes((await github(read, "GET", `/repos/${ORG}/${REPO}/${path}`)).status), `it can read ${path}`);
});

test("read-settings can't change anything", async () => {
  const team = (await github(read, "GET", `/orgs/${ORG}/teams/${TEAM}`)).body;
  const tries = [
    ["PATCH", `/repos/${ORG}/${REPO}`, { has_wiki: false }],
    ["PUT", `/repos/${ORG}/${REPO}/contents/refused.txt`, { message: "This must fail", content: "eA==" }],
    ["POST", `/repos/${ORG}/${REPO}/actions/variables`, { name: "REFUSED", value: "x" }],
    ["PATCH", `/orgs/${ORG}/teams/${TEAM}`, { description: team.description }],
  ];
  for (const [method, path, body] of tries) {
    assert.ok(REFUSED.includes((await github(read, method, path, body)).status), `${method} ${path} went through`);
  }
});

test("change-settings changes a repo and a team, and puts them back", async () => {
  const variable = `/repos/${ORG}/${REPO}/actions/variables`, name = "ACCESS_APP_TEST";
  await github(change, "DELETE", `${variable}/${name}`); // left by a run that was cut off
  assert.equal((await github(change, "POST", variable, { name, value: "one" })).status, 201);
  assert.equal((await github(change, "PATCH", `${variable}/${name}`, { name, value: "two" })).status, 204);
  assert.equal((await github(change, "GET", `${variable}/${name}`)).body.value, "two");
  assert.equal((await github(change, "DELETE", `${variable}/${name}`)).status, 204);

  const path = `/orgs/${ORG}/teams/${TEAM}`, { description } = (await github(change, "GET", path)).body;
  try {
    assert.equal((await github(change, "PATCH", path, { description: `${description} (being tested)` })).status, 200);
  } finally {
    assert.equal((await github(change, "PATCH", path, { description })).status, 200);
  }
  assert.equal((await github(change, "GET", path)).body.description, description);
});

test("neither token reaches a repo outside its list", async () => {
  for (const token of [read, change]) {
    const { repositories } = (await github(token, "GET", "/installation/repositories?per_page=100")).body;
    assert.deepEqual(repositories.map((r) => r.name), [REPO]);
    assert.ok(REFUSED.includes((await github(token, "GET", `/repos/${ORG}/${OFF_LIMITS}/contents/`)).status));
    assert.ok(REFUSED.includes((await github(token, "POST", `/repos/${ORG}/${OFF_LIMITS}/actions/variables`, { name: "REFUSED", value: "x" })).status));
  }
});

test("AWS refuses a function to anyone but its own caller", async () => {
  assert.ok((await invoke("plan", "change-settings")).denied);
  assert.ok((await invoke("apply", "read-settings")).denied);
  // Callers get the checked version only.
  assert.ok((await invoke("plan", "read-settings", {}, "candidate")).denied);
  assert.ok((await invoke("plan", "read-settings", {}, "")).denied);
  assert.ok((await invoke("changes", "tag-release")).denied);
  assert.ok((await invoke("release", "open-pull-request")).denied);
  assert.ok((await invoke("release", "merge-pull-request")).denied);
  for (const name of ["read-settings", "change-settings", "open-pull-request", "merge-pull-request", "tag-release"]) assert.ok((await invoke("monitor", name)).denied, name);
  for (const name of ["read-activity", "move-waiting-jobs", "read-security", "set-webhook", "request-access"]) assert.ok((await invoke("plan", name)).denied, name);
  for (const name of ["read-settings", "read-activity", "open-pull-request"]) for (const role of ["siem", "portal"]) assert.ok((await invoke(role, name)).denied, `${role} ${name}`);
});

test("a caller can't sign with the key itself", async () => {
  for (const role of ["plan", "apply", "changes", "release", "monitor", "siem", "portal"]) {
    const r = await aws(role, "kms", "sign", "--region", process.env.AWS_REGION, "--key-id", "alias/aws-dev-github-access-1-kms", "--message", "eA==", "--signing-algorithm", "RSASSA_PKCS1_V1_5_SHA_256");
    assert.ok(!r.ok && /AccessDenied/.test(r.out), r.out);
  }
});

test("a machine outside AWS gets a token that has runners, and nothing else", async () => {
  const token = await machine();
  try {
    assert.equal((await github(token, "GET", `/orgs/${ORG}/actions/runners?per_page=1`)).status, 200);
    assert.equal((await github(token, "GET", `/orgs/${ORG}/actions/runner-groups?per_page=1`)).status, 200);
    for (const path of [`/orgs/${ORG}/actions/secrets`, `/repos/${ORG}/${REPO}/rulesets`, `/repos/${ORG}/${REPO}/contents/`, `/repos/${ORG}/${REPO}/actions/variables`]) {
      assert.ok(REFUSED.includes((await github(token, "GET", path)).status), `it can read ${path}`);
    }
  } finally {
    await github(token, "DELETE", "/installation/token");
  }
  for (const role of ["plan", "apply", "changes", "release", "machine", "monitor", "siem", "portal"]) for (const name of ["manage-runners", "add-runner"]) assert.ok((await invoke(role, name)).denied, `${role} can call ${name} too`);
});

test("a machine adds a runner for its own label, and nothing else", async () => {
  const label = "access-app-test", name = () => `${label}.tester-${randomBytes(4).toString("hex")}`;
  const [list, made, other, theirs] = await machine([{}, { name: name(), label }, { name: name(), label: "ubuntu-latest" }, { name: `${label}.desktop-00000000`, label }]);
  assert.ok(made.config && made.id, made.refused);
  assert.match(other.refused, /may not run jobs for ubuntu-latest/);
  assert.match(theirs.refused, /tester's runners/);
  try {
    // Its token lists runners, and can't add or remove one.
    const { runners } = (await github(list.token, "GET", `/orgs/${ORG}/actions/runners?per_page=100`)).body;
    assert.deepEqual(runners.find((r) => r.id === made.id)?.labels.map((l) => l.name), [label]);
    for (const [method, path, body] of [["POST", "generate-jitconfig", { name: name(), runner_group_id: 1, labels: [label] }], ["POST", "registration-token"], ["DELETE", made.id]]) {
      assert.ok(REFUSED.includes((await github(list.token, method, `/orgs/${ORG}/actions/runners/${path}`, body)).status), `${method} ${path} went through`);
    }
    const notIts = runners.find((r) => !r.name.includes(".tester-"));
    if (notIts) assert.match((await machine([{ remove: notIts.id }]))[0].refused, /isn't one of tester's/);
  } finally {
    await github(list.token, "DELETE", "/installation/token");
    assert.equal((await machine([{ remove: made.id }]))[0].removed, true);
  }
});

test("a caller can't ask for more", async () => {
  const r = await invoke("plan", "read-settings", { permissions: { contents: "write" }, repositories: [OFF_LIMITS] });
  assert.match(r.refused, /takes no settings/);
});

// ---- The functions that do the work themselves

const repo = `/repos/${ORG}/${REPO}`;
const main = async () => (await github(change, "GET", `${repo}/git/ref/heads/main`)).body.object.sha;

test("open-pull-request opens one, updates it, closes it, and leaves a person's branch alone", async () => {
  const branch = "jumpstart/e2e", commit = await main(), access = `/orgs/${ORG}/teams/${TEAM}${repo}`;
  const close = async (number) => (await invoke("changes", "open-pull-request", { repository: REPO, close: number, body: "The test is over." })).body;
  const send = (text, more) => invoke("changes", "open-pull-request", {
    repository: REPO, branch, commit, title: "Test: a pull request by the dev copy", body: "github-access-app's tests opened this, and delete its branch when they are done.", files: [{ path: "e2e/uv.lock", content: text }], ...more,
  });
  await github(change, "DELETE", `${repo}/git/refs/heads/${branch}`); // left by a run that was cut off
  try {
    assert.equal((await github(change, "PUT", access, { permission: "pull" })).status, 204); // a team without access can't be asked
    const first = await send("one\n", { labels: ["access-request"], review_teams: [TEAM] });
    assert.ok(first.body?.opened, first.error);
    assert.equal(first.body.asked, true, first.body.why_not_asked);
    const second = await send(`${new Date().toISOString()}\n`);
    assert.deepEqual([second.body?.number, second.body?.opened], [first.body.number, false], second.error);
    assert.equal(await main(), commit, "main moved");
    assert.equal(second.body.token, undefined);
    assert.equal((await close(first.body.number))?.closed, true);
    assert.equal((await close(first.body.number))?.closed, false, "it was closed already");

    // Someone else's commit makes the branch theirs. The settings token stands in for a person: it's
    // the same app, so the commit names another author.
    const base = (await github(change, "GET", `${repo}/git/commits/${second.body.commit}`)).body;
    const theirs = (await github(change, "POST", `${repo}/git/commits`, { message: "By someone else", tree: base.tree.sha, parents: [second.body.commit], author: { name: "Someone else", email: "nobody@example.invalid" } })).body.sha;
    assert.equal((await github(change, "PATCH", `${repo}/git/refs/heads/${branch}`, { sha: theirs })).status, 200);
    assert.match((await send("three\n")).refused, /Someone else pushed/);
  } finally {
    await Promise.all([`${repo}/git/refs/heads/${branch}`, access].map((path) => github(change, "DELETE", path)));
  }
});

test("open-pull-request refuses what it shouldn't do", async () => {
  const commit = await main(), files = [{ path: "e2e/uv.lock", content: "x" }], ask = { repository: REPO, branch: "jumpstart/refused", commit, title: "Refused", body: "This must fail", files };
  for (const [more, why] of [
    [{ branch: "main" }, /must be a branch that starts with/],
    [{ repository: OFF_LIMITS }, /isn't allowed to work on/],
    [{ files: [{ path: ".github/workflows/new.yml", content: "on: push" }] }, /only Jumpstart's releases may change/],
    [{ files: [{ path: "README.md", content: "x" }] }, /isn't a file this may change/],
    [{ merge: true }, /doesn't take merge/],
  ]) assert.match((await invoke("changes", "open-pull-request", { ...ask, ...more })).refused, why);
  assert.equal((await github(change, "GET", `${repo}/git/ref/heads/jumpstart/refused`)).status, 404);
});

test("merge-pull-request merges its own one only after its checks", async () => {
  // A file that names a release there never was: the test moves it to the next one.
  const branch = "jumpstart/e2e-merge", path = "e2e/release.tf";
  const now = async () => Buffer.from((await github(change, "GET", `${repo}/contents/${path}?ref=main`)).body.content, "base64").toString();
  const text = (await now()).replace(/(?<=ref=v0\.0\.)\d+/, (n) => Number(n) + 1);
  const merge = (number, commit) => invoke("changes", "merge-pull-request", { repository: REPO, number, commit });
  await github(change, "DELETE", `${repo}/git/refs/heads/${branch}`); // left by a run that was cut off
  try {
    const made = await invoke("changes", "open-pull-request", {
      repository: REPO, branch, commit: await main(), title: "Test: merged by the dev copy", body: "github-access-app's tests opened this, and merge it.", files: [{ path, content: text }],
    });
    assert.ok(made.body?.opened, made.error);
    const { number, commit } = made.body;
    assert.match((await merge(number, await main())).refused, /isn't the latest commit/);
    assert.match((await merge(1, commit)).refused, /isn't a pull request this opened|closed|isn't the latest/);

    // The test repo's own check may take a while, or be done by now.
    let r = await merge(number, commit);
    for (const end = Date.now() + 180_000; r.body?.waiting && Date.now() < end; r = await merge(number, commit)) await new Promise((done) => setTimeout(done, 5_000));
    assert.equal(r.body?.merged, true, r.error ?? r.body?.waiting);
    const merged_at = (await github(change, "GET", `${repo}/commits/main`)).body.commit.committer.date;
    const { workflow_runs: runs } = (await github(read, "GET", `${repo}/actions/runs?head_sha=${commit}`)).body;
    assert.ok(runs.length && runs.every((run) => run.conclusion === "success" && run.updated_at <= merged_at), "it merged before its checks had passed");
    assert.equal(await now(), text);
  } finally {
    await github(change, "DELETE", `${repo}/git/refs/heads/${branch}`);
  }
});

test("read-activity sees what a service that watches needs, and changes nothing", async () => {
  const { token } = (await invoke("monitor", "read-activity")).body;
  try {
    for (const path of [`${repo}/actions/runs?per_page=1`, `${repo}/pulls?per_page=1`, `${repo}/contents/README.md`, `/orgs/${ORG}/actions/runners?per_page=1`, `/organizations/${ORG}/settings/billing/usage`]) {
      assert.equal((await github(token, "GET", path)).status, 200, path);
    }
    for (const [method, path, body] of [
      ["PUT", `${repo}/contents/refused.txt`, { message: "This must fail", content: "eA==" }],
      ["POST", `${repo}/deployments`, { ref: "main", required_contexts: [] }],
      ["POST", `/orgs/${ORG}/actions/runners/registration-token`],
      ["PATCH", repo, { has_wiki: false }],
    ]) assert.ok(REFUSED.includes((await github(token, method, path, body)).status), `${method} ${path} went through`);
  } finally {
    await github(token, "DELETE", "/installation/token");
  }
});

test("read-security sees owners, apps and rules, and no code", async () => {
  const { token } = (await invoke("siem", "read-security")).body;
  try {
    for (const path of [`/orgs/${ORG}/members?role=admin`, `/orgs/${ORG}/outside_collaborators`, `/orgs/${ORG}/installations`, `/orgs/${ORG}/repos?type=all`, `${repo}/rulesets`]) {
      assert.equal((await github(token, "GET", path)).status, 200, path);
    }
    for (const [method, path, body] of [["GET", `${repo}/contents/README.md`], ["PATCH", repo, { has_wiki: false }], ["DELETE", `/orgs/${ORG}/teams/${TEAM}${repo}`]]) {
      assert.ok(REFUSED.includes((await github(token, method, path, body)).status), `${method} ${path} went through`);
    }
  } finally {
    await github(token, "DELETE", "/installation/token");
  }
});

// The test repo's access-request.yml closes the request again.
test("request-access files a request that starts the repo's workflow, and reads it back", async () => {
  const ask = (what) => invoke("portal", "request-access", { repository: REPO, ...what });
  const id = `AR-${Date.now()}`, body = `Filed by github-access-app's tests.\n\n\`\`\`yaml access-request\nrequest_id: ${id}\n\`\`\``;
  const made = await ask({ title: "Test: a request for access", body });
  assert.ok(made.body?.number, made.error);
  const look = async () => (await ask({ list: "requests" })).body.requests.find((r) => r.number === made.body.number);
  let found; // GitHub lists a new issue a moment after it is made
  for (const end = Date.now() + 90_000; Date.now() < end && found?.state !== "closed"; await new Promise((done) => setTimeout(done, 5_000))) found = await look();
  assert.equal(found?.state, "closed", "it wasn't listed, or the workflow didn't start");
  assert.match(found.body, new RegExp(id));
  assert.match((await ask({ config: "infra/jumpstart.yaml" })).body?.config, /github-access-app-test/);
  assert.match((await ask({ title: "Hello", body: "Not a request" })).refused, /must have one/);
  assert.match((await ask({ repository: OFF_LIMITS, list: "requests" })).refused, /isn't allowed to work on/);
});

// Nobody has these addresses, so nothing reads what GitHub sends there. While the dev app's
// webhook is off in its settings, this shows only that the function says so.
test("set-webhook points the app's webhook at one Lambda function, and nowhere else", async (t) => {
  const secret = randomBytes(32).toString("hex"), at = (letter) => `https://${letter.repeat(40)}.lambda-url.us-west-2.on.aws/`;
  const ask = (more) => invoke("siem", "set-webhook", { url: at("a"), secret, ...more });
  const first = await ask({ url: at("b") });
  if (first.refused) t.diagnostic("The dev app's webhook is off, so changing it isn't tested.");
  if (first.refused) return assert.match(first.refused, /^The app's webhook is off\..*\/settings\/apps\/jumpstart-sf-dev$/);
  assert.deepEqual([first.body?.url, first.body?.app], [at("b"), "jumpstart-sf-dev"], first.error);
  assert.equal((await ask()).body?.changed, true);
  assert.equal((await ask()).body?.changed, false);
  assert.equal((await ask({ replace: true })).body?.changed, true);
  assert.match((await ask({ url: "https://example.com/" })).refused, /the URL of a Lambda function/);
  assert.ok(!JSON.stringify(await ask()).includes(secret));
});

// The test repo's waiting.yml asks for a machine that doesn't exist, until its second attempt.
test("move-waiting-jobs gets a run that waits for a machine done on GitHub's runners", async () => {
  const branch = "jumpstart/e2e-waiting", { token } = (await invoke("monitor", "read-activity")).body;
  const until = async (what, seconds, look) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((done) => setTimeout(done, 3_000))) { const found = await look(); if (found) return found; }
    assert.fail(`${what} didn't happen within ${seconds} seconds`);
  };
  await github(change, "DELETE", `${repo}/git/refs/heads/${branch}`); // left by a run that was cut off
  let number;
  try {
    const made = await invoke("changes", "open-pull-request", {
      repository: REPO, branch, commit: await main(), title: "Test: a run that waits for a machine", body: "github-access-app's tests opened this, and close it.", files: [{ path: "e2e/uv.lock", content: `${new Date().toISOString()}\n` }],
    });
    assert.ok(made.body?.opened, made.error);
    number = made.body.number;
    const run = await until("The run", 60, async () => (await github(token, "GET", `${repo}/actions/workflows/waiting.yml/runs?head_sha=${made.body.commit}`)).body.workflow_runs?.[0]);
    const asked = await invoke("monitor", "move-waiting-jobs", { repository: REPO, run: run.id });
    assert.equal(asked.body?.asked, true, asked.error);
    const done = await until("The move", 180, async () => { const r = (await github(token, "GET", `${repo}/actions/runs/${run.id}`)).body; return r.run_attempt === 2 && r.status === "completed" && r; });
    assert.equal(done.conclusion, "success");
    assert.equal((await invoke("monitor", "move-waiting-jobs", { repository: REPO, run: run.id })).body?.asked, false);
    assert.match((await invoke("monitor", "move-waiting-jobs", { repository: OFF_LIMITS, run: run.id })).refused, /isn't allowed to work on/);
  } finally {
    if (number) await invoke("changes", "open-pull-request", { repository: REPO, close: number, body: "The test is over." });
    await Promise.all([github(change, "DELETE", `${repo}/git/refs/heads/${branch}`), github(token, "DELETE", "/installation/token")]);
  }
});

test("tag-release tags main, never moves a release, and refuses a commit that isn't on main", async () => {
  const commit = await main();
  const tags = (await github(change, "GET", `${repo}/git/matching-refs/tags/v1.0.`)).body.map((t) => Number(t.ref.split(".").at(-1)));
  const tag = `v1.0.${Math.max(-1, ...tags) + 1}`;
  const made = await invoke("release", "tag-release", { repository: REPO, tag, commit });
  assert.deepEqual([made.body?.tag, made.body?.tagged], [tag, true], made.error);
  assert.equal((await github(change, "GET", `${repo}/git/ref/tags/${tag}`)).body.object.sha, commit);

  const tree = (await github(change, "GET", `${repo}/git/commits/${commit}`)).body.tree.sha;
  const stray = (await github(change, "POST", `${repo}/git/commits`, { message: "Not on main", tree, parents: [commit] })).body.sha;
  const next = `v1.0.${Number(tag.split(".").at(-1)) + 1}`;
  assert.match((await invoke("release", "tag-release", { repository: REPO, tag: next, commit: stray })).refused, /isn't on main/);
  assert.match((await invoke("release", "tag-release", { repository: REPO, tag, commit: stray })).refused, /already exists/);
  assert.match((await invoke("release", "tag-release", { repository: OFF_LIMITS, tag, commit })).refused, /isn't allowed to work on/);
  // This job runs in the service's own repo, so it can prove that and nothing else.
  const ask = (audience) => fetch(`${process.env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${audience}`, { headers: { Authorization: `bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } }).then(async (r) => (await r.json()).value);
  assert.match((await invoke("release", "tag-release", { repository: REPO, tag: next, commit, proof: await ask("github-access-app") })).refused, /A job of jumpstartsf\/github-access-app can't ask for/);
  assert.match((await invoke("release", "tag-release", { repository: REPO, tag: next, commit, proof: await ask("sts.amazonaws.com") })).refused, /must be a token for github-access-app/);
});
