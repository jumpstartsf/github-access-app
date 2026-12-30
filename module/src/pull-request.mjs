// Opens a pull request, brings one it opened up to date, or closes one it opened. It
// gives no token, and there is nothing here that merges, approves or pushes to main.
import { kinds, refuse, take } from "./input.mjs";

const WORKFLOW = /^\.github\/workflows\//i;
const LABELS = { "High Priority": { color: "d93f0b", description: "Look at this first" }, Security: { color: "b60205", description: "Fixes a vulnerability" }, "access-request": { color: "1d76db", description: "Gives someone access" } };

const path = (v) => typeof v === "string" && v.length <= 400 && !/[\0\\]/.test(v) && v.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
const files = {
  ok: (v) => Array.isArray(v) && v.length > 0 && v.length <= 300 && v.every((f) => f && Object.keys(f).every((k) => k === "path" || k === "content") && path(f.path) && (f.content === null || typeof f.content === "string"))
    && new Set(v.map((f) => f.path)).size === v.length,
  says: "a list of { path, content }, each file once, with content null for a file to delete",
};
const branch = { ok: (v) => typeof v === "string" && v.length <= 200 && /^jumpstart(\/[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*)+$/.test(v) && !v.endsWith(".lock"), says: "a branch that starts with jumpstart/" };
const labels = { ok: (v) => Array.isArray(v) && v.every((l) => Object.hasOwn(LABELS, l)), says: `some of ${Object.keys(LABELS).join(", ")}` };

const teams = { ok: (v) => Array.isArray(v) && v.length <= 15 && v.every((t) => typeof t === "string" && /^[a-z0-9][a-z0-9_-]{0,99}$/.test(t)), says: "a list of up to 15 teams, by the names in their GitHub addresses" };

/** With close, the number of a pull request of its own, it closes that one and body says why. */
export const read = (event) => take(event, event?.close !== undefined ? { repository: kinds.repository, close: kinds.number, body: kinds.body } : {
  repository: kinds.repository, branch, commit: kinds.commit, files, title: kinds.title, body: kinds.body, "labels?": labels, "review_teams?": teams, "replaces?": kinds.number,
});

/** A token changes workflow files only when this pull request does, and sees the teams only to ask one. */
export const permissions = ({ files = [], review_teams = [] }) => ({ contents: "write", pull_requests: "write", ...(review_teams.length ? { members: "read" } : {}), ...(files.some((f) => WORKFLOW.test(f.path)) ? { workflows: "write" } : {}) });

/** A workflow without the releases of Jumpstart's workflows that it names. */
const unpinned = (text) => text.replace(/((?:uses:\s*["']?jumpstartsf\/reusable-workflows\/\.github\/workflows\/[\w.-]+\.ya?ml@)|(?:repository:\s*jumpstartsf\/reusable-workflows\s+ref:\s*))v\d+(?:\.\d+\.\d+)?(?![\w.-])/g, "$1");

// Someone else's commit makes a branch theirs. A merge from main doesn't.
const ours = (bot, commits) => commits.every((c) => c.author?.login === bot || (c.parents?.length ?? 0) > 1);

async function shut({ api }, pull, why) {
  await api("POST", `/issues/${pull.number}/comments`, { body: why });
  await api("PATCH", `/pulls/${pull.number}`, { state: "closed" });
}

async function close(use, { close: number, body }) {
  const pull = await use.api("GET", `/pulls/${number}`).catch(use.or(404, null));
  if (pull?.user?.login !== use.bot) refuse(`#${number} isn't a pull request this opened.`);
  const done = { number, url: pull.html_url, closed: false };
  if (pull.state !== "open") return done;
  const commits = await use.api("GET", `/pulls/${number}/commits?per_page=100`);
  if (commits.length === 100 || !ours(use.bot, commits)) refuse(`Someone else pushed to #${number}, so it's theirs now.`);
  await shut(use, pull, body);
  return { ...done, closed: true };
}

export async function work(use, input) {
  if (input.close) return close(use, input);
  const { api, or, org, bot } = use;
  const { repository, branch, commit, title, body, files } = input;
  const { default_branch: main } = await api("GET", "");
  // Built on main as it is or was, so nothing else rides along.
  const from = await api("GET", `/compare/${encodeURIComponent(main)}...${commit}?per_page=1`).catch(or(404, {}));
  if (!["identical", "behind"].includes(from.status)) refuse(`${commit} isn't on ${main}.`);

  // A pushed branch can start its own workflows, so all that may change in one is
  // the release of Jumpstart's workflows it names.
  for (const f of files.filter((f) => WORKFLOW.test(f.path))) {
    const now = f.content === null ? null : await api("GET", `/contents/${f.path.split("/").map(encodeURIComponent).join("/")}?ref=${commit}`).catch(or(404, null));
    if (now?.type !== "file" || unpinned(Buffer.from(now.content, "base64").toString()) !== unpinned(f.content)) refuse(`In ${f.path}, only the release of Jumpstart's workflows may change.`);
  }

  const before = await api("GET", `/compare/${encodeURIComponent(main)}...${encodeURIComponent(branch)}?per_page=100`).catch(or(404, null));
  if (before && (before.total_commits > 100 || !ours(bot, before.commits))) refuse(`Someone else pushed to ${branch}, so it's theirs now.`);

  const base = await api("GET", `/git/commits/${commit}`);
  const tree = await api("POST", "/git/trees", { base_tree: base.tree.sha, tree: files.map((f) => ({ path: f.path, mode: "100644", type: "blob", ...(f.content === null ? { sha: null } : { content: f.content }) })) });
  if (tree.sha === base.tree.sha) refuse("This changes nothing.");
  const { sha } = await api("POST", "/git/commits", { message: title, tree: tree.sha, parents: [commit] });
  if (before) await api("PATCH", `/git/refs/heads/${branch}`, { sha, force: true });
  else await api("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha });

  let [open] = await api("GET", `/pulls?state=open&base=${encodeURIComponent(main)}&head=${encodeURIComponent(`${org}:${branch}`)}`);
  // GitHub can leave one open after its branch is deleted, and it never follows a new branch.
  if (open && !before) {
    await shut(use, open, "This one's branch was deleted, so a new pull request takes its place.");
    open = undefined;
  }
  const pull = open ? await api("PATCH", `/pulls/${open.number}`, { title, body }) : await api("POST", "/pulls", { title, body, head: branch, base: main });
  for (const name of input.labels ?? []) await api("POST", "/labels", { name, ...LABELS[name] }).catch(or(422, null));
  if (input.labels?.length) await api("POST", `/issues/${pull.number}/labels`, { labels: input.labels });

  // Asking for a review helps, and no pull request is worth less without it: a team may have no access to the repo.
  const asked = open || !input.review_teams?.length ? {}
    : await api("POST", `/pulls/${pull.number}/requested_reviewers`, { team_reviewers: input.review_teams }).then(() => ({ asked: true }), (e) => ({ asked: false, why_not_asked: e.message }));

  if (input.replaces && input.replaces !== pull.number) {
    const old = await api("GET", `/pulls/${input.replaces}`);
    if (old.state === "open" && old.user?.login === bot) await shut(use, old, `#${pull.number} has everything this one does, so this isn't needed.`);
  }
  return { number: pull.number, url: pull.html_url, commit: sha, opened: !open, ...asked };
}
