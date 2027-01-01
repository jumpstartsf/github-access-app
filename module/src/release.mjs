// Tags a release and publishes it. It gives no token. It tags only a commit on
// main, or an approved hotfix: the latest release plus one pull request.
import { kinds, refuse, take } from "./input.mjs";
import { proof } from "./proof.mjs";

export const read = (event) => take(event, {
  repository: kinds.repository, tag: kinds.release, commit: kinds.commit, "hotfix?": kinds.number, "message?": kinds.body, "move_major?": kinds.yes, "proof?": proof,
});

export const permissions = () => ({ contents: "write", pull_requests: "read" });

const parts = (tag) => tag.slice(1).split(".").map(Number);
export const compare = (a, b) => { const [x, y] = [parts(a), parts(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

/** As many approvals of this exact commit as main asks for, by people who didn't write it, one of them an admin. */
async function approved({ api }, number, author, commit, main) {
  const rules = await api("GET", `/rules/branches/${encodeURIComponent(main)}?per_page=100`);
  const needed = Math.max(0, ...rules.filter((r) => r.type === "pull_request").map((r) => r.parameters?.required_approving_review_count ?? 0));
  if (!needed) return;
  const list = async (path) => {
    const out = [];
    for (let page = 1; ; page++) {
      const some = await api("GET", `${path}?per_page=100&page=${page}`);
      out.push(...some);
      if (some.length < 100) return out;
    }
  };
  const last = new Map();
  for (const r of await list(`/pulls/${number}/reviews`)) if (r.user && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) last.set(r.user.login, r);
  if ([...last.values()].some((r) => r.state === "CHANGES_REQUESTED")) refuse(`Someone asked for changes on #${number}.`);
  const commits = await list(`/pulls/${number}/commits`);
  const unknown = commits.find((c) => !c.author?.login || !c.committer?.login);
  if (unknown) refuse(`GitHub doesn't know who wrote ${unknown.sha.slice(0, 12)} in #${number}, so nobody can tell whether they approved it themselves. Commit it with an email address that is on a GitHub account.`);
  const writers = new Set([author, ...commits.flatMap((c) => [c.author.login, c.committer.login])]);
  const rights = [];
  for (const [who, r] of last) if (r.state === "APPROVED" && r.commit_id === commit && !writers.has(who)) rights.push((await api("GET", `/collaborators/${encodeURIComponent(who)}/permission`)).permission);
  const count = rights.filter((p) => p === "write" || p === "admin").length;
  if (count < needed || !rights.includes("admin")) refuse(`#${number} needs ${needed} approval${needed > 1 ? "s" : ""} of ${commit.slice(0, 12)} by people who didn't write it, one of them an admin of this repo.`);
}

export async function work(use, { tag, commit, hotfix, message, move_major }) {
  const { api, or, org, repository } = use;
  const { default_branch: main } = await api("GET", "");
  const status = async (from, to) => (await api("GET", `/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}?per_page=1`).catch(or(404, {}))).status;

  const tags = (await api("GET", "/git/matching-refs/tags/v")).map((r) => ({ tag: r.ref.slice("refs/tags/".length), object: r.object }));
  const releases = tags.filter((t) => kinds.release.ok(t.tag)).sort((a, b) => compare(b.tag, a.tag));
  const [ma, mi, pa] = parts(tag), there = releases.find((t) => t.tag === tag);
  const at = there?.object.type === "tag" ? (await api("GET", `/git/tags/${there.object.sha}`)).object.sha : there?.object.sha;
  if (there && at !== commit) refuse(`${tag} already exists, at another commit. A release never moves.`);
  const newer = releases.find((t) => compare(t.tag, tag) > 0);
  if (newer) refuse(`${newer.tag} is newer than ${tag}.`);

  const place = await status(main, commit);
  if (!["identical", "behind"].includes(place)) {
    if (!hotfix) refuse(`${commit} isn't on ${main}, and no hotfix pull request was named.`);
    const pull = await api("GET", `/pulls/${hotfix}`);
    if (pull.head?.sha !== commit || pull.head.repo?.full_name !== `${org}/${repository}` || pull.base?.ref !== main || pull.draft || (pull.state !== "open" && !pull.merged)) refuse(`#${hotfix} isn't a pull request to ${main} with ${commit} as its latest commit.`);
    const last = releases.find((t) => t.tag !== tag);
    if (!last || last.tag !== `v${ma}.${mi}.${pa - 1}`) refuse(`A hotfix is the next patch of the latest release${last ? `, ${last.tag}` : ", and nothing is released yet"}.`);
    // The release and the fix, and nothing else that is waiting on main.
    const [fix, release] = await Promise.all([commit, last.tag].map(async (c) => (await api("GET", `/compare/${encodeURIComponent(main)}...${c}?per_page=1`)).merge_base_commit?.sha));
    if (await status(last.tag, commit) !== "ahead" || fix !== release) refuse(`#${hotfix} must be ${last.tag} plus the fix, and nothing else from ${main}.`);
    await approved(use, hotfix, pull.user?.login, commit, main);
  }

  if (!there) {
    // A message makes it a tag that carries it. That one is made first, then named.
    const object = message ? (await api("POST", "/git/tags", { tag, message, object: commit, type: "commit" })).sha : commit;
    // GitHub lets an app tag an older commit only while the workflow files on main are still the same.
    await api("POST", "/git/refs", { ref: `refs/tags/${tag}`, sha: object }).catch((e) => {
      if (e.status === 403 && place === "behind") refuse(`GitHub won't let an app tag ${commit.slice(0, 12)}, most likely because ${main} got other workflow files since. Release the latest commit of ${main} in its place.`);
      throw e;
    });
  }
  if (move_major) {
    const major = `v${ma}`;
    if (tags.some((t) => t.tag === major)) await api("PATCH", `/git/refs/tags/${major}`, { sha: commit, force: true });
    else await api("POST", "/git/refs", { ref: `refs/tags/${major}`, sha: commit });
  }
  const before = releases.find((t) => t.tag !== tag)?.tag;
  const release = await api("GET", `/releases/tags/${tag}`).catch(or(404, null))
    ?? await api("POST", "/releases", { tag_name: tag, name: tag, generate_release_notes: true, make_latest: "true", ...(before ? { previous_tag_name: before } : {}) });
  return { tag, commit, url: release.html_url, tagged: !there };
}
