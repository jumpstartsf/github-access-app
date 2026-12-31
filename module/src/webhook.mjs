// Points the app's webhook at the company's own receiver, such as a SIEM's. GitHub lets
// only the app itself do that, so this signs in as the app and gives nothing back.
import { kinds, refuse, take } from "./input.mjs";

const receiver = { ok: (v) => typeof v === "string" && /^https:\/\/[a-z0-9]{10,64}\.lambda-url\.[a-z0-9-]{5,30}\.on\.aws\/$/.test(v), says: "the URL of a Lambda function, such as https://abc123.lambda-url.us-west-2.on.aws/" };
const secret = { ok: (v) => typeof v === "string" && /^[A-Za-z0-9_-]{32,200}$/.test(v), says: "32 or more letters, digits, - and _" };

export const read = (event) => take(event, { url: receiver, secret, "replace?": kinds.yes });

/** replace also sends the secret when the URL is right already: GitHub never says what the secret is. */
export async function work({ api, or, org }, { url, secret, replace }) {
  const { slug } = await api("GET", "/app");
  // GitHub knows no webhook of an app whose settings have it off, and lets only a person turn it on.
  const off = or(404, null);
  const now = await api("GET", "/app/hook/config").catch(off);
  const changed = replace === true || now?.url !== url || now?.content_type !== "json";
  if (changed && !await api("PATCH", "/app/hook/config", { url, secret, content_type: "json", insecure_ssl: "0" }).catch(off)) {
    refuse(`The app's webhook is off. An org owner can turn it on, with Active and any URL: https://github.com/organizations/${org}/settings/apps/${slug}`);
  }
  const [last] = await api("GET", "/app/hook/deliveries?per_page=1");
  // The app's name is what GitHub calls whoever made a change through it.
  return { url, changed, last_delivery: last?.delivered_at ?? null, app: slug };
}
