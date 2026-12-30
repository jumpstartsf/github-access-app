// Runs import-key.sh against an aws command of our own, and opens what it would have
// sent to KMS the way KMS does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { constants, createDecipheriv, createHash, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "import-key.sh"), alias = "alias/acme-1-kms";

function cloudshell(state, pems) {
  const home = mkdtempSync(join(tmpdir(), "home-")), wrapping = generateKeyPairSync("rsa", { modulusLength: 4096 }), app = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicKey = app.publicKey.export({ type: "spki", format: "der" });
  writeFileSync(join(home, "aws"), `#!/usr/bin/env bash
case "$2" in
  describe-key) printf 'id-1\\t${state}\\n' ;;
  get-parameters-for-import) echo '${JSON.stringify({ PublicKey: wrapping.publicKey.export({ type: "spki", format: "der" }).toString("base64"), ImportToken: "dG9rZW4=" })}' ;;
  import-key-material) for a in "$@"; do case "$a" in fileb://*/material) cp "\${a#fileb://}" "${home}/sent" ;; esac; done ;;
  get-public-key) echo '${publicKey.toString("base64")}' ;;
esac
`);
  chmodSync(join(home, "aws"), 0o755);
  for (const name of pems) writeFileSync(join(home, name), app.privateKey.export({ type: "pkcs1", format: "pem" }));
  const r = spawnSync("bash", [script, alias], { env: { PATH: `${home}:${process.env.PATH}`, HOME: home }, encoding: "utf8" });
  return { ...r, home, wrapping, app, fingerprint: createHash("sha256").update(publicKey).digest("base64") };
}

test("KMS gets the app's key, encrypted, and the file is gone", () => {
  const c = cloudshell("PendingImport", ["app.pem"]);
  assert.equal(c.status, 0, c.stderr);
  const sent = readFileSync(join(c.home, "sent"));
  const aes = privateDecrypt({ key: c.wrapping.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, sent.subarray(0, 512));
  const open = createDecipheriv("id-aes256-wrap-pad", aes, Buffer.from("A65959A6", "hex"));
  const key = Buffer.concat([open.update(sent.subarray(512)), open.final()]);
  assert.deepEqual(key, c.app.privateKey.export({ type: "pkcs8", format: "der" }));
  assert.ok(!existsSync(join(c.home, "app.pem")));
  assert.ok(c.stdout.includes(`SHA256:${c.fingerprint}`));
  assert.ok(!c.stdout.includes("PRIVATE KEY"));
});

test("it stops, and keeps the file, when something is off", () => {
  for (const [state, pems, says] of [
    ["PendingImport", [], /No \.pem file/],
    ["PendingImport", ["a.pem", "b.pem"], /More than one/],
    ["Enabled", ["app.pem"], /already holds a key/],
  ]) {
    const c = cloudshell(state, pems);
    assert.notEqual(c.status, 0);
    assert.match(c.stderr, says);
    assert.ok(!existsSync(join(c.home, "sent")));
    for (const p of pems) assert.ok(existsSync(join(c.home, p)));
  }
});
