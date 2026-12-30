// The setup page, with a GitHub and a KMS that live in memory. KMS opens the key the way the real one does.
import assert from "node:assert/strict";
import { constants, createDecipheriv, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { test } from "node:test";
import { APP_EVENTS, APP_PERMISSIONS, FUNCTIONS } from "../src/functions.mjs";
import { run } from "../src/index.mjs";
import { setup } from "../src/setup.mjs";
import { world } from "./world.mjs";

const app = generateKeyPairSync("rsa", { modulusLength: 2048 }), wrapping = generateKeyPairSync("rsa", { modulusLength: 4096 });
const pem = app.privateKey.export({ type: "pkcs1", format: "pem" });

function place({ owner = "Acme", fails = {} } = {}) {
  const p = { logs: [], state: "PendingImport", codes: new Set(["code_123"]), asked: 0, works: false };
  const may = (what) => { if (fails[what]) throw Object.assign(new Error(`secret ${what}`), { name: "KMSInternalException" }); };
  p.context = {
    org: "acme",
    log: (line) => p.logs.push(line),
    aws: {
      keyState: async () => p.state,
      importParameters: async () => { may("parameters"); return { wrappingKey: wrapping.publicKey.export({ type: "spki", format: "der" }), importToken: "token" }; },
      importKey: async (material, token) => {
        may("import");
        assert.equal(token, "token");
        const aes = privateDecrypt({ key: wrapping.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, material.subarray(0, 512));
        const open = createDecipheriv("id-aes256-wrap-pad", aes, Buffer.from("A65959A6", "hex"));
        p.key = Buffer.concat([open.update(material.subarray(512)), open.final()]);
        p.state = "Enabled";
      },
      saveAppId: async (id, by) => { may("save"); p.saved = id; p.by = by; },
      setupBy: async () => p.by,
      works: async () => { p.checks = (p.checks ?? 0) + 1; return p.works; },
    },
    fetch: async (url, { method }) => {
      p.asked++;
      assert.equal(method, "POST");
      const code = /^https:\/\/api\.github\.com\/app-manifests\/([^/]+)\/conversions$/.exec(url)[1];
      if (!p.codes.delete(code)) return { ok: false, status: 404 };
      return { ok: true, status: 201, json: async () => ({ id: 4242, slug: "acme-jumpstart", owner: { login: owner }, pem, client_secret: "cs_1", webhook_secret: "ws_1" }) };
    },
  };
  p.get = (rawPath, queryStringParameters, cookies, method = "GET") => setup({ rawPath, queryStringParameters, cookies, requestContext: { domainName: "abc.lambda-url.us-west-2.on.aws", http: { method } } }, p.context);
  p.begin = async () => { const r = await p.get("/"), cookie = r.cookies[0].split(";")[0]; return { page: r, cookie, state: cookie.split("=")[1] }; };
  p.create = async () => { const { cookie, state } = await p.begin(); p.cookie = cookie; return p.get("/created", { code: "code_123", state }, [cookie]); };
  return p;
}

test("two clicks take the key into KMS, and nothing else sees it", async () => {
  const p = place(), created = await p.create();
  assert.equal(created.statusCode, 303);
  assert.equal(created.headers.location, "https://github.com/apps/acme-jumpstart/installations/new");
  assert.deepEqual(p.key, app.privateKey.export({ type: "pkcs8", format: "der" }));
  assert.equal(p.saved, "4242");
  assert.doesNotMatch(p.logs.join() + JSON.stringify(created), /PRIVATE KEY|code_123|cs_1|ws_1/);
  assert.match((await p.get("/installed", {}, [p.cookie])).body, /doesn&#39;t work yet/);
  p.works = true;
  assert.match((await p.get("/installed", {}, [p.cookie])).body, /All set/);
});

test("only the browser that did the setup can check it", async () => {
  const before = place(), { cookie } = await before.begin();
  assert.equal((await before.get("/installed", {}, [cookie])).statusCode, 403);
  const p = place();
  await p.create();
  for (const cookies of [undefined, ["__Host-setup="], ["__Host-setup=forged"], [`__Host-setup=${p.by}`]]) assert.equal((await p.get("/installed", {}, cookies)).statusCode, 403);
  assert.deepEqual([before.checks, p.checks], [undefined, undefined]);
  assert.ok(!p.by.includes(p.cookie.split("=")[1])); // what is saved can't be used as the cookie
});

test("GitHub gets what every function needs, and no more", async () => {
  const { page } = await place().begin();
  const sent = JSON.parse(/name="manifest" value="([^"]*)"/.exec(page.body)[1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)));
  assert.match(page.body, /action="https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=[\w-]{32}"/);
  assert.deepEqual(sent.default_permissions, APP_PERMISSIONS);
  assert.equal(sent.redirect_url, "https://abc.lambda-url.us-west-2.on.aws/created");
  assert.equal(sent.public, false);
  assert.deepEqual([sent.hook_attributes, sent.default_events], [{ url: "https://abc.lambda-url.us-west-2.on.aws/webhook", active: true }, APP_EVENTS]);
  const rank = { read: 1, write: 2 };
  for (const [name, { permissions }] of Object.entries(FUNCTIONS)) for (const [p, level] of Object.entries(permissions)) assert.ok(rank[APP_PERMISSIONS[p]] >= rank[level], `${name} needs ${p}`);
  for (const [p, level] of Object.entries(APP_PERMISSIONS)) assert.ok(Object.values(FUNCTIONS).some((f) => f.permissions[p] === level), p);
});

test("once KMS has a key, the page creates nothing", async () => {
  const p = place(), { cookie, state } = await p.begin();
  p.state = "Enabled";
  assert.equal((await p.get("/")).statusCode, 410);
  assert.equal((await p.get("/created", { code: "code_123", state }, [cookie])).statusCode, 410);
  assert.equal(p.asked, 0);
});

test("an app of another owner is refused", async () => {
  const p = place({ owner: "mallory" });
  assert.equal((await p.create()).statusCode, 403);
  assert.deepEqual([p.key, p.saved], [undefined, undefined]);
});

test("a setup that didn't begin in this browser is refused, and its code not used", async () => {
  const p = place(), { cookie, state } = await p.begin();
  for (const [query, cookies] of [[{ code: "code_123", state }, undefined], [{ code: "code_123", state: "other" }, [cookie]], [{ code: "code_123" }, [cookie]], [{ code: "code_123", state: "" }, ["__Host-setup="]], [{ code: "../user", state }, [cookie]], [{ state }, [cookie]]]) {
    assert.equal((await p.get("/created", query, cookies)).statusCode, 400);
  }
  assert.equal((await p.get("/", {}, [], "POST")).statusCode, 404);
  assert.equal((await p.get("/favicon.ico")).statusCode, 404);
  assert.equal(p.asked, 0);
});

test("when something fails, it says what to do and never why in GitHub's or KMS's words", async () => {
  const before = place({ fails: { parameters: true } });
  await assert.rejects(before.create()); // the handler answers
  assert.equal(before.asked, 0);
  const spent = place();
  spent.codes.clear();
  assert.match((await spent.create()).body, /works once/);
  const refused = place({ fails: { import: true } });
  const answer = await refused.create();
  assert.match(answer.body, /Delete the app/);
  assert.equal(refused.saved, undefined);
  assert.doesNotMatch(answer.body + refused.logs.join(), /secret import/);
  assert.match((await place({ fails: { save: true } }).create()).body, /Set github\.app_id to 4242/);
});

test("a function takes the saved App ID only while it has none of its own", async () => {
  const permissions = FUNCTIONS.change_settings.permissions, env = { FUNCTION: "read_settings", ORG: "acme", APP_ID: "", APP_PARAMETER: "/a/app-id", KEYS: "new" };
  const w = world({ permissions }), read = [];
  const go = (more, value) => run({}, { ...env, ...more }, { ...w.options, readParameter: async (name) => { read.push(name); return value; } });
  assert.ok((await go({}, "123")).token);
  assert.ok((await go({ APP_ID: "123" }, "9")).token);
  assert.deepEqual(read, ["/a/app-id"]);
  await assert.rejects(go({}, undefined), /no GitHub app yet/);
  await assert.rejects(go({}, "abc"), /a number/);
});
