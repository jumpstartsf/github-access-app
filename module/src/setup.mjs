// The setup page: an owner clicks Create, then Install, and the app's key goes from
// GitHub into this account's KMS. Nobody sees it on the way. Terraform adds the page
// only while there is no app, and removes it once there is one.
//
//   GET /                     a button that sends the app's settings to GitHub
//   GET /created?code&state   where GitHub sends the browser with a code, good for an hour
//   GET /installed            where GitHub sends the browser after the install
import { constants, createCipheriv, createHash, createPrivateKey, createPublicKey, publicEncrypt, randomBytes, timingSafeEqual } from "node:crypto";
import { APP_EVENTS, APP_PERMISSIONS } from "./functions.mjs";

const GITHUB = "https://github.com", COOKIE = "__Host-setup=", SAVED = "The GitHub app's ID, saved by the setup page for browser ";

/** The key as KMS takes it (RSA_AES_KEY_WRAP_SHA_256): encrypted with a one-time AES key, and that with KMS's own. */
export function wrap(pem, wrappingKey) {
  const key = createPrivateKey(pem).export({ type: "pkcs8", format: "der" }), aes = randomBytes(32);
  const cipher = createCipheriv("id-aes256-wrap-pad", aes, Buffer.from("A65959A6", "hex"));
  const kms = createPublicKey({ key: Buffer.from(wrappingKey), type: "spki", format: "der" });
  return Buffer.concat([
    publicEncrypt({ key: kms, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, aes),
    cipher.update(key), cipher.final(),
  ]);
}

/** What GitHub shows for the key in the app's settings. */
const fingerprint = (pem) => `SHA256:${createHash("sha256").update(createPublicKey(pem).export({ type: "spki", format: "der" })).digest("base64")}`;

/** The browser's own mark from the start of the setup, and how it is remembered with the App ID. */
const mark = (event) => (event.cookies ?? []).find((c) => c.startsWith(COOKIE))?.slice(COOKIE.length) ?? "";
const remember = (state) => createHash("sha256").update(state).digest("hex");

const escape = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const STYLE = "body{font:16px/1.5 system-ui;max-width:34rem;margin:12vh auto;padding:0 1.5rem;color:#1a1a1a}button{font:600 16px system-ui;padding:.7rem 1.2rem;border:0;border-radius:8px;background:#1f7a43;color:#fff;cursor:pointer}code{background:#f1f1ee;padding:.15rem .4rem;border-radius:4px}";
function page(statusCode, title, html, { form = "'none'", ...more } = {}) {
  return {
    statusCode,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action ${form}`,
    },
    body: `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title><style>${STYLE}</style><h1>${escape(title)}</h1>${html}</html>`,
    ...more,
  };
}
const say = (statusCode, title, text) => page(statusCode, title, `<p>${escape(text)}</p>`);

export function manifest(org, self) {
  return {
    name: `${org.slice(0, 24)} Jumpstart`, // GitHub takes 34 characters
    url: `${GITHUB}/${org}`,
    description: "Runs Jumpstart for this organization. Its key stays in the organization's own AWS.",
    public: false,
    // Nobody can turn a webhook on later but by hand. So it is on from the start, to this
    // page, which ignores it and is soon gone. A SIEM's address takes its place (webhook.mjs).
    hook_attributes: { url: `${self}/webhook`, active: true },
    redirect_url: `${self}/created`,
    setup_url: `${self}/installed`,
    default_permissions: APP_PERMISSIONS,
    default_events: APP_EVENTS,
  };
}

export async function setup(event, { org, aws, fetch = globalThis.fetch, log = console.log }) {
  const self = `https://${event.requestContext.domainName}`, path = event.rawPath, query = event.queryStringParameters ?? {};
  if (event.requestContext.http.method !== "GET" || !["/", "/created", "/installed"].includes(path)) return say(404, "Nothing here", "Open the setup link again.");

  // KMS takes one key, and never another in its place. From then on this creates nothing.
  const waiting = await aws.keyState() === "PendingImport";

  if (path === "/installed") {
    // The check calls GitHub, so only the browser that did the setup can run it.
    const state = mark(event);
    if (waiting || !state || !same(remember(state), await aws.setupBy() ?? "")) return say(403, "Can't check from here", "Only the browser that set the app up can check it, for an hour. The next Terraform apply checks it too.");
    if (await aws.works()) return say(200, "All set", "Jumpstart can use your GitHub app now. You can close this page.");
    return say(200, "Not ready yet", `The app doesn't work yet. Check that it is installed on ${org} with all its permissions, then reload this page.`);
  }
  if (!waiting) return say(410, "Already set up", "This organization's app has its key. There is nothing left to do here.");

  if (path === "/") {
    const state = randomBytes(24).toString("base64url");
    return page(200, `Create ${org}'s GitHub app`, `<p>Sign in to GitHub as an owner of <strong>${escape(org)}</strong> first. GitHub then asks you to create the app, and to install it.</p>
<form method="post" action="${GITHUB}/organizations/${escape(org)}/settings/apps/new?state=${state}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest(org, self)))}"><button>Continue on GitHub</button></form>`, {
      form: GITHUB,
      cookies: [`${COOKIE}${state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600`],
    });
  }

  // Only a setup that began in this browser goes on.
  const state = mark(event);
  if (!state || !same(state, query.state ?? "")) return say(400, "Start again", "This setup didn't start in this browser. Open the setup link again.");
  if (!/^[A-Za-z0-9_-]{6,100}$/.test(query.code ?? "")) return say(400, "Start again", "GitHub sent no code. Open the setup link again.");

  // First, because the code works once: if KMS has a problem, the code is still good.
  const { wrappingKey, importToken } = await aws.importParameters();
  const response = await fetch(`https://api.github.com/app-manifests/${query.code}/conversions`, {
    method: "POST",
    headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "github-access-app" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    log(JSON.stringify({ setup: "GitHub refused the code", status: response.status }));
    return say(400, "GitHub didn't accept the code", "It works once, for an hour. If the app was created, delete it in the organization's settings. Then open the setup link again.");
  }
  const app = await response.json(); // it also has a client secret and a webhook secret, which nothing here keeps

  // Anyone can make an app of their own and send its code here. Only the organization's counts.
  if (app.owner?.login?.toLowerCase() !== org.toLowerCase()) {
    log(JSON.stringify({ setup: "refused an app of another owner", app: app.id }));
    return say(403, "Wrong owner", `That app doesn't belong to ${org}. Nothing was stored.`);
  }
  try {
    await aws.importKey(wrap(app.pem, wrappingKey), importToken);
  } catch (e) {
    log(JSON.stringify({ setup: "KMS refused the key", app: app.id, error: e.name }));
    return say(500, "The key wasn't stored", "Delete the app in the organization's settings, then open the setup link again.");
  }
  log(JSON.stringify({ setup: "key loaded", app: app.id, slug: app.slug, fingerprint: fingerprint(app.pem) }));
  try {
    await aws.saveAppId(String(app.id), remember(state));
  } catch (e) {
    log(JSON.stringify({ setup: "the App ID wasn't saved", app: app.id, error: e.name }));
    return say(500, "One thing is left", `The key is stored, but the App ID isn't. Set github.app_id to ${app.id} in Terraform, and install the app from its settings on GitHub.`);
  }
  return { statusCode: 303, headers: { location: `${GITHUB}/apps/${encodeURIComponent(app.slug)}/installations/new`, "cache-control": "no-store", "referrer-policy": "no-referrer" }, body: "" };
}

/** What it may do in AWS. Terraform allows nothing else. */
async function connect({ KEY, APP_PARAMETER, CHECK }) {
  const [kms, ssm, lambda] = await Promise.all([import("@aws-sdk/client-kms"), import("@aws-sdk/client-ssm"), import("@aws-sdk/client-lambda")]); // part of the Lambda runtime
  const keys = new kms.KMSClient({}), parameters = new ssm.SSMClient({}), functions = new lambda.LambdaClient({});
  return {
    keyState: async () => (await keys.send(new kms.DescribeKeyCommand({ KeyId: KEY }))).KeyMetadata.KeyState,
    importParameters: async () => {
      const p = await keys.send(new kms.GetParametersForImportCommand({ KeyId: KEY, WrappingAlgorithm: "RSA_AES_KEY_WRAP_SHA_256", WrappingKeySpec: "RSA_4096" }));
      return { wrappingKey: p.PublicKey, importToken: p.ImportToken };
    },
    importKey: (EncryptedKeyMaterial, ImportToken) => keys.send(new kms.ImportKeyMaterialCommand({ KeyId: KEY, EncryptedKeyMaterial, ImportToken, ExpirationModel: "KEY_MATERIAL_DOES_NOT_EXPIRE" })),
    // The mark goes in the parameter's description, which only its history gives back.
    saveAppId: (Value, by) => parameters.send(new ssm.PutParameterCommand({ Name: APP_PARAMETER, Value, Description: `${SAVED}${by}`, Type: "String", Overwrite: true })),
    setupBy: async () => {
      const { Parameters = [] } = await parameters.send(new ssm.GetParameterHistoryCommand({ Name: APP_PARAMETER })).catch((e) => { if (e.name === "ParameterNotFound") return {}; throw e; });
      return Parameters.at(-1)?.Description?.replace(SAVED, "");
    },
    works: async () => !(await functions.send(new lambda.InvokeCommand({ FunctionName: CHECK, Payload: JSON.stringify({ check: true }) }))).FunctionError,
  };
}

let aws;
export async function handler(event) {
  try {
    return await setup(event, { org: process.env.ORG, aws: aws ??= await connect(process.env) });
  } catch (e) {
    // Only the kind of error: its text could repeat what was sent.
    console.log(JSON.stringify({ setup: "failed", error: e.name }));
    return say(500, "Something went wrong", "Wait a minute, then open the setup link again. If GitHub shows an app that this made, delete it first.");
  }
}
