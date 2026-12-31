// Merges a pull request that this app opened, once every check has passed, and only when all
// it does is move Jumpstart's releases to newer ones. Nobody has it unless Terraform turns it on. GitHub's own rules for the branch still hold: the app
// has no way around them, so a pull request that needs a review waits for one.
import { onlyNewReleases, reader } from "./changes.mjs";
import { kinds, refuse, take } from "./input.mjs";

export const read = (event) => take(event, { repository: kinds.repository, number: kinds.number, commit: kinds.commit });

// What main brings into the branch, and what is merged, may be a workflow.
export const permissions = () => ({ contents: "write", pull_requests: "write", workflows: "write", actions: "read" });

const SETTLES = 2 * 60_000;

/** Merged, or waiting for something that passes by itself. What a person has to look at is a refusal. */
export async function work(use, { number, commit }) {
  const { api, or, org, repository, bot } = use;
  const pull = await api("GET", `/pulls/${number}`).catch(or(404, null));
  if (pull?.user?.login !== bot) refuse(`#${number} isn't a pull request this opened.`);
  const answer = (more) => ({ number, url: pull.html_url, merged: false, ...more });
  if (pull.merged) return answer({ merged: true });
  if (pull.state !== "open" || pull.draft) refuse(`#${number} is ${pull.draft ? "a draft" : "closed"}.`);
  const { default_branch: main } = await api("GET", "");
  if (pull.base.ref !== main || pull.head.repo?.full_name !== `${org}/${repository}` || !pull.head.ref.startsWith("jumpstart/")) refuse(`#${number} isn't from a branch in jumpstart/ to ${main}.`);
  if (pull.head.sha !== commit) refuse(`${commit} isn't the latest commit of #${number}.`);

  // GitHub signs what an app commits, as web-flow. An author's name alone could be anyone's,
  // and so could a signature.
  const commits = await api("GET", `/pulls/${number}/commits?per_page=100`);
  if (commits.length === 100 || !commits.every((c) => c.author?.login === bot && c.committer?.login === "web-flow" && c.commit?.verification?.verified)) refuse(`Someone else pushed to #${number}, so a person merges it.`);

  if (pull.mergeable_state === "behind") {
    await api("PUT", `/pulls/${number}/update-branch`, { expected_head_sha: commit });
    return answer({ waiting: `It gets the newest ${main} first, and is checked again.` });
  }
  // A run's next job is a check only once it starts, so whole runs have to be done.
  const { workflow_runs: runs } = await api("GET", `/actions/runs?head_sha=${commit}&per_page=100`);
  if (!runs.length) return answer({ waiting: "Nothing has checked it yet." });
  if (runs.some((r) => r.status !== "completed")) return answer({ waiting: "Its checks are still running." });
  if (!pull.mergeable_state || pull.mergeable_state === "unknown") return answer({ waiting: "GitHub is still working out whether it can merge." });
  if (pull.mergeable_state === "dirty") refuse(`#${number} can't merge: it conflicts with ${main}.`);
  if (pull.mergeable_state !== "clean") {
    // A pull request learns that its last check passed some seconds after the check does.
    const passed = runs.every((r) => ["success", "skipped", "neutral"].includes(r.conclusion));
    if (passed && Date.now() - Math.max(...runs.map((r) => Date.parse(r.updated_at))) < SETTLES) return answer({ waiting: "Its checks have only just passed." });
    refuse(`#${number} can't merge: a check failed, or it needs a review.`);
  }
  const { merge_base_commit: from, files } = await api("GET", `/compare/${encodeURIComponent(main)}...${commit}`);
  const [before, after] = [from.sha, commit].map((at) => reader(use, at));
  for (const f of files) {
    const [a, b] = f.status === "modified" ? await Promise.all([before(f.filename), after(f.filename)]) : [null, null];
    if (a === null || b === null || !onlyNewReleases(f.filename, a, b)) refuse(`#${number} can't merge: in ${f.filename}, it does more than move Jumpstart's releases to newer ones, so a person merges it.`);
  }
  if (!files.length || files.length >= 300) refuse(`#${number} can't merge: GitHub doesn't list every file it changes, so a person merges it.`);
  await api("PUT", `/pulls/${number}/merge`, { merge_method: "squash", sha: commit });
  return answer({ merged: true });
}
