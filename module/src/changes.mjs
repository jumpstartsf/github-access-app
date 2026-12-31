// Which files a pull request may change, and how. CI runs what a pull request brings
// before anyone reviews it, so this takes only what keeping a repo up to date needs.
import { refuse } from "./input.mjs";
import { compare } from "./release.mjs";

/** A release of Jumpstart's own code, where Terraform and workflows name it. */
const PINS = [
  [/\.tf$/i, /(github\.com\/jumpstartsf\/(?:modules|github-access-app)\.git\/\/[\w./-]+\?ref=)(v\d+(?:\.\d+\.\d+)?)(?=")/g],
  [/^\.github\/workflows\/[^/]+\.ya?ml$/i, /((?:uses:\s*["']?jumpstartsf\/reusable-workflows\/\.github\/workflows\/[\w.-]+\.ya?ml@)|(?:repository:\s*jumpstartsf\/reusable-workflows\s+ref:\s*))(v\d+(?:\.\d+\.\d+)?)(?![\w.-])/g],
];
const pin = (path) => PINS.find(([file]) => file.test(path))?.[1];
const exact = (v) => v.includes(".");
/** v1 moves by itself, so any exact v1 release may take its place. */
const newer = (from, to) => exact(to) && from.split(".")[0] === to.split(".")[0] && (!exact(from) || compare(from, to) < 0);

/** Whether all that changes is that Jumpstart's releases move to newer ones, in the same major version. */
export function onlyNewReleases(path, before, after) {
  const named = pin(path);
  if (!named || before === after || before.replace(named, "$1") !== after.replace(named, "$1")) return false;
  const [from, to] = [before, after].map((text) => [...text.matchAll(named)].map((m) => m[2]));
  return from.length === to.length && from.every((v, i) => v === to[i] || newer(v, to[i]));
}

const DEPENDENCIES = ["dependencies", "devDependencies", "optionalDependencies"];
/** Whether a package.json only asks for other versions of what it has. Its scripts would run in CI. */
export function onlyNewVersions(before, after) {
  let a, b;
  try { [a, b] = [JSON.parse(before), JSON.parse(after)]; } catch { return false; }
  const versions = (m) => DEPENDENCIES.flatMap((kind) => Object.entries(m?.[kind] ?? {}).map(([name, version]) => [`${kind} ${name}`, version]));
  const had = new Map(versions(a)), rest = (m) => JSON.stringify({ ...m, ...Object.fromEntries(DEPENDENCIES.filter((kind) => m?.[kind]).map((kind) => [kind, Object.keys(m[kind]).sort()])) });
  return rest(a) === rest(b) && versions(b).every(([key, version]) => version === had.get(key) || /^[\^~]?\d[\w.+-]*$/.test(version));
}

/** Files that may change in any way: lock files, Dockerfiles, and the settings and records people review. */
const WHOLE = [
  /^(package-lock\.json|pnpm-lock\.yaml|uv\.lock|Cargo\.lock|go\.mod|go\.sum)$/,
  /^(.+\.)?(dockerfile|containerfile)(\..+)?$/i,
  /^jumpstart\.yaml$/,
  /^\d{4}-q[1-4]\.(md|json)$/, // an access review
];

/** Refuses a file it may not change. now gives a file's text before the change, or null. */
export async function check({ path, content }, now) {
  const name = path.split("/").at(-1), hidden = /^\.github\//i.test(path);
  if (!hidden && WHOLE.some((known) => known.test(name))) return;
  if (pin(path)) {
    const before = await now(path);
    if (before === null || (before !== content && !onlyNewReleases(path, before, content))) refuse(`In ${path}, only Jumpstart's releases may change, to newer ones.`);
  } else if (!hidden && name === "package.json") {
    const before = await now(path);
    if (before === null || !onlyNewVersions(before, content)) refuse(`In ${path}, only the versions of what it has may change.`);
  } else refuse(`${path} isn't a file this may change.`);
}

/** A file's text at a commit. Null when there is none, or it is too big for GitHub to show. */
export const reader = ({ api, or }, commit) => async (path) => {
  const file = await api("GET", `/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${commit}`).catch(or(404, null));
  return file?.type === "file" && file.encoding === "base64" ? Buffer.from(file.content, "base64").toString() : null;
};
