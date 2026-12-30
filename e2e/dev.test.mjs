// The dev copy against the real GitHub and AWS. It changes only the two test repos
// and the test team, and puts back what it changes.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { aws, github, invoke, OFF_LIMITS, ORG, REPO, TEAM } from "./lib.mjs";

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
});

test("a caller can't sign with the key itself", async () => {
  for (const role of ["plan", "apply"]) {
    const r = await aws(role, "kms", "sign", "--region", process.env.AWS_REGION, "--key-id", "alias/aws-dev-github-access-1-kms", "--message", "eA==", "--signing-algorithm", "RSASSA_PKCS1_V1_5_SHA_256");
    assert.ok(!r.ok && /AccessDenied/.test(r.out), r.out);
  }
});

test("a caller can't ask for more", async () => {
  const r = await invoke("plan", "read-settings", { permissions: { contents: "write" }, repositories: [OFF_LIMITS] });
  assert.match(r.error, /takes no settings/);
});
