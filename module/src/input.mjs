// What a caller may send to the functions that do the work themselves.

export class RefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = "RefusedError";
  }
}
export const refuse = (message) => { throw new RefusedError(message); };

const SHA = /^[0-9a-f]{40}$/;
const text = (max) => ({ ok: (v) => typeof v === "string" && v.trim() !== "" && v.length <= max, says: `text of up to ${max} characters` });
export const kinds = {
  repository: { ok: (v) => typeof v === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(v) && !/^\.+$/.test(v), says: "a repo's name, without its owner" },
  commit: { ok: (v) => typeof v === "string" && SHA.test(v), says: "a commit's 40 characters" },
  number: { ok: (v) => Number.isInteger(v) && v > 0, says: "a number" },
  yes: { ok: (v) => typeof v === "boolean", says: "true or false" },
  title: text(250),
  body: text(60_000),
  release: { ok: (v) => typeof v === "string" && /^v(0|[1-9]\d{0,5})(\.(0|[1-9]\d{0,5})){2}$/.test(v), says: "a version, such as v1.2.3" },
};

/** The event, if it holds what the function takes and nothing else. A ? marks what may be left out. */
export function take(event, shape) {
  const names = new Set(Object.keys(shape).map((k) => k.replace("?", "")));
  const unknown = Object.keys(event ?? {}).filter((k) => !names.has(k));
  if (unknown.length) refuse(`This function doesn't take ${unknown.join(", ")}.`);
  const out = {};
  for (const [key, kind] of Object.entries(shape)) {
    const name = key.replace("?", ""), value = event?.[name];
    if (value === undefined && key.endsWith("?")) continue;
    if (!kind.ok(value)) refuse(`${name} must be ${kind.says}.`);
    out[name] = value;
  }
  return out;
}
