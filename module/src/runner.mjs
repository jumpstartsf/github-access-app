// Adds runners for one machine, one job each, and removes them again. The machine gets
// a setup for that one runner, which works once, and never a token that adds others.
import { kinds, refuse, take } from "./input.mjs";

const NAME = /^([a-z][a-z0-9-]{1,39})(?:\.([a-z][a-z0-9-]{0,19}))?-[0-9a-f]{8}$/;
const name = { ok: (v) => typeof v === "string" && v.length <= 64 && NAME.test(v), says: "a runner's name: its label, a dot and the machine's name, a dash and 8 of 0-9 and a-f" };
const label = { ok: (v) => typeof v === "string" && v.length <= 40, says: "one of the machine's labels" };

/** Without anything, it gives a token that lists the runners. */
export const read = (event) => {
  if (!Object.keys(event ?? {}).length) return {};
  return take(event, event.remove !== undefined ? { remove: kinds.number } : { name, label });
};

export const permissions = (input) => ({ organization_self_hosted_runners: input && !Object.keys(input).length ? "read" : "write" });

/** Whether this is a runner of this machine's: one of its labels, and no other machine's name. */
const its = (runner, machine, labels) => {
  const [, label, owner = machine] = NAME.exec(runner) ?? [];
  return owner === machine && labels.includes(label);
};

export async function work({ api, or, machine, labels }, { name, label, remove }) {
  if (remove) {
    const runner = await api("GET", `/actions/runners/${remove}`).catch(or(404, null));
    if (!runner) return { remove, removed: true };
    if (!its(runner.name, machine, labels)) refuse(`${runner.name} isn't one of ${machine}'s runners.`);
    // GitHub refuses while it is on a job.
    return { remove, removed: await api("DELETE", `/actions/runners/${remove}`).then(() => true, or(404, true)).catch(or(422, false)) };
  }
  if (!labels.includes(label)) refuse(`${machine} may not run jobs for ${label}, only for ${labels.join(", ")}.`);
  if (!its(name, machine, [label])) refuse(`${machine}'s runners for ${label} are named ${label}.${machine}- and 8 of 0-9 and a-f.`);
  const made = await api("POST", "/actions/runners/generate-jitconfig", { name, runner_group_id: 1, labels: [label], work_folder: "_work" });
  return { name, id: made.runner?.id, config: made.encoded_jit_config };
}

/** The setup is as good as the runner it is for, so it stays out of the log. */
export const logged = ({ config, ...rest }) => rest;
