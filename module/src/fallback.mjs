// Moves a run whose jobs wait for the company's own machines to GitHub's runners. It
// only asks: the repo's own runner-fallback workflow does it, and checks again first.
//
// Starting a workflow takes a permission that can start any workflow, one that applies
// changes included. A deployment record can't, so this makes one, always the same but
// for the run's number, and the workflow starts on it.
import { kinds, refuse, take } from "./input.mjs";

export const read = (event) => take(event, { repository: kinds.repository, run: kinds.number });

export const permissions = () => ({ actions: "read", deployments: "write" });

export async function work({ api, or }, { run }) {
  const found = await api("GET", `/actions/runs/${run}`).catch(or(404, null));
  if (!found) refuse(`There is no run ${run} here.`);
  if (found.status === "completed" || found.run_attempt !== 1) return { run, url: found.html_url, asked: false };
  const { default_branch: main } = await api("GET", "");
  await api("POST", "/deployments", {
    ref: main, task: "jumpstart-runner-fallback", environment: "runner-fallback", description: "Run waiting jobs on GitHub's runners",
    auto_merge: false, required_contexts: [], transient_environment: true, payload: { run_id: run },
  });
  return { run, url: found.html_url, asked: true };
}
