// What a page where people ask for access needs from GitHub: the config that says who may
// have what, the requests so far, and a new one. A request is an issue that the repo's own
// access-request workflow reads. This can't open any other kind, and gives no access itself.
import { kinds, refuse, take } from "./input.mjs";

const LABEL = "access-request";
const BLOCK = /^```yaml access-request\n[\s\S]*?\n```$/gm;
const config = { ok: (v) => typeof v === "string" && /^([A-Za-z0-9_-][A-Za-z0-9._-]*\/){0,5}jumpstart\.yaml$/.test(v) && !v.includes(".."), says: "the path of a jumpstart.yaml" };
const requests = { ok: (v) => v === "requests", says: "requests" };

export const read = (event) => take(event, event?.config !== undefined ? { repository: kinds.repository, config }
  : event?.list !== undefined ? { repository: kinds.repository, list: requests }
  : { repository: kinds.repository, title: kinds.title, body: kinds.body });

export const permissions = ({ config, list }) => (config ? { contents: "read" } : list ? { issues: "read", pull_requests: "read" } : { issues: "write" });

/** The log says what was asked, and not what is in the config or who asked for what. */
export const logged = ({ config, requests, ...did }) => ({ ...did, ...(config === undefined ? {} : { read: "config" }), ...(requests ? { read: `${requests.length} requests` } : {}) });

export async function work({ api, or }, { config, list, title, body }) {
  if (config) {
    const file = await api("GET", `/contents/${config}`).catch(or(404, null));
    if (typeof file?.content !== "string" || !file.content) refuse(`There is no ${config} here.`);
    return { config: Buffer.from(file.content, "base64").toString("utf8") };
  }
  if (list) {
    // Issues and the pull requests they led to, which carry the same label.
    const found = await api("GET", `/issues?labels=${LABEL}&state=all&sort=created&direction=desc&per_page=100`);
    const waiting = found.filter((i) => i.pull_request && i.state === "open").slice(0, 30);
    const approved = new Set();
    await Promise.all(waiting.map(async ({ number }) => {
      if ((await api("GET", `/pulls/${number}/reviews?per_page=100`)).some((r) => r.state === "APPROVED")) approved.add(number);
    }));
    return {
      requests: found.map((i) => ({
        number: i.number, url: i.html_url, state: i.state, body: i.body ?? "", created_at: i.created_at, comments: i.comments,
        ...(i.pull_request ? { pull_request: { merged_at: i.pull_request.merged_at ?? null, approved: approved.has(i.number) } } : {}),
      })),
    };
  }
  if (body.match(BLOCK)?.length !== 1) refuse("body must have one ```yaml access-request block.");
  const issue = await api("POST", "/issues", { title, body, labels: [LABEL] });
  return { number: issue.number, url: issue.html_url };
}
