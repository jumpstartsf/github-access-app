// A GitHub repo that lives in memory: just what the functions that do the work use.
import { createHash } from "node:crypto";

const BOT = "acme-jumpstart[bot]";

export function repo(name = "infra") {
  const r = { name, objects: new Map(), refs: new Map(), pulls: [], releases: [], reviews: {}, rights: {}, approvals: 1, runs: null, state: "clean", teams: ["team-security"], posts: [], waiting: new Map(), deployments: [] };
  const put = (object) => { const sha = createHash("sha1").update(JSON.stringify(object)).digest("hex"); r.objects.set(sha, { ...object, sha }); return sha; };
  let clock = 0;
  /** A commit of a person's or the app's own. files replaces what the parent had. */
  r.commit = (files, { on = [], by = "dan", forged } = {}) => {
    const tree = put({ files: { ...(on.length ? r.files(on[0]) : {}), ...files } });
    return put({ tree, parents: on, by, forged, at: clock++ });
  };
  r.files = (commit) => r.objects.get(r.objects.get(commit).tree).files;
  r.history = (commit) => { const seen = new Set(), go = [commit]; while (go.length) { const c = go.pop(); if (!seen.has(c)) { seen.add(c); go.push(...r.objects.get(c).parents); } } return [...seen]; };
  const resolve = (ref) => {
    const sha = r.refs.get(`heads/${ref}`) ?? r.refs.get(`tags/${ref}`) ?? (r.objects.has(ref) ? ref : undefined);
    const object = sha && r.objects.get(sha);
    return object?.object ?? sha;
  };
  const shown = (c) => { const o = r.objects.get(c); return { sha: c, author: o.by ? { login: o.by } : null, commit: { verification: { verified: o.by === BOT && o.forged !== "unsigned" } }, committer: { login: o.forged ? "eve" : "web-flow" }, parents: o.parents.map((sha) => ({ sha })) }; };
  const changed = (a, b) => {
    const [was, is] = [r.files(a), r.files(b)];
    return [...new Set([...Object.keys(was), ...Object.keys(is)])].filter((f) => was[f] !== is[f]).map((filename) => ({ filename, status: !(filename in was) ? "added" : !(filename in is) ? "removed" : "modified" }));
  };
  const no = (status = 404, message = "Not Found") => [status, { message }];

  r.answer = (method, path, body, may) => {
    const url = new URL(`https://x${path}`), at = decodeURIComponent(url.pathname), q = url.searchParams;
    if (method !== "GET") {
      const wants = /^\/(pulls|labels|issues)/.test(at) ? "pull_requests" : at === "/deployments" ? "deployments" : "contents";
      if (may[wants] !== "write") return no(403, "Resource not accessible by integration");
      r.posts.push(`${method} ${at}`);
    }
    let m;
    if (method === "GET") {
      if (at === "/") return [200, { default_branch: "main" }];
      if ((m = /^\/compare\/(.+)\.\.\.(.+)$/.exec(at))) {
        const [a, b] = [resolve(m[1]), resolve(m[2])];
        if (!a || !b) return no();
        const [x, y] = [r.history(a), r.history(b)], ahead = y.filter((c) => !x.includes(c)), behind = x.filter((c) => !y.includes(c));
        const shared = y.filter((c) => x.includes(c)).sort((p, n) => r.objects.get(n).at - r.objects.get(p).at)[0];
        return [200, { status: ahead.length ? (behind.length ? "diverged" : "ahead") : behind.length ? "behind" : "identical", total_commits: ahead.length, commits: ahead.map(shown), merge_base_commit: { sha: shared }, files: changed(shared, b) }];
      }
      if ((m = /^\/contents\/(.+)$/.exec(at))) { const text = r.files(q.get("ref"))[m[1]]; return text === undefined ? no() : [200, { type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") }]; }
      if ((m = /^\/git\/commits\/(.+)$/.exec(at))) return [200, { sha: m[1], tree: { sha: r.objects.get(m[1]).tree } }];
      if ((m = /^\/git\/tags\/(.+)$/.exec(at))) return [200, { object: { sha: r.objects.get(m[1]).object } }];
      if (at === "/git/matching-refs/tags/v") return [200, [...r.refs].filter(([k]) => k.startsWith("tags/v")).map(([k, sha]) => ({ ref: `refs/${k}`, object: { sha, type: r.objects.get(sha).object ? "tag" : "commit" } }))];
      if (at === "/pulls") return [200, r.pulls.filter((p) => p.state === "open" && `acme:${p.head.ref}` === q.get("head"))];
      if ((m = /^\/pulls\/(\d+)$/.exec(at))) { const p = r.pulls[m[1] - 1]; return p ? [200, { ...p, head: { ...p.head, sha: p.head.sha }, mergeable_state: r.state }] : no(); }
      if ((m = /^\/actions\/runs\/(\d+)$/.exec(at))) { const run = r.waiting.get(Number(m[1])); return may.actions !== "read" ? no(403) : run ? [200, { id: Number(m[1]), run_attempt: 1, status: "queued", html_url: `https://github.com/acme/${name}/actions/runs/${m[1]}`, ...run }] : no(); }
      if (at === "/actions/runs") return may.actions === "read" ? [200, { workflow_runs: (r.runs ?? ["completed"]).map((run) => ({ conclusion: "success", updated_at: "2026-12-30T00:00:00Z", ...(typeof run === "string" ? { status: run } : run) })) }] : no(403);
      if ((m = /^\/pulls\/(\d+)\/reviews$/.exec(at))) return [200, r.reviews[m[1]] ?? []];
      if ((m = /^\/pulls\/(\d+)\/commits$/.exec(at))) { const main = r.history(r.refs.get("heads/main")); return [200, r.history(r.pulls[m[1] - 1].head.sha).filter((c) => !main.includes(c)).map(shown)]; }
      if ((m = /^\/collaborators\/(.+)\/permission$/.exec(at))) return [200, { permission: r.rights[m[1]] ?? "read" }];
      if (at === "/rules/branches/main") return [200, r.approvals ? [{ type: "pull_request", parameters: { required_approving_review_count: r.approvals } }] : [{ type: "deletion" }]];
      if ((m = /^\/releases\/tags\/(.+)$/.exec(at))) { const made = r.releases.find((x) => x.tag_name === m[1]); return made ? [200, made] : no(); }
      return no();
    }
    if ((m = /^\/pulls\/(\d+)\/(update-branch|merge)$/.exec(at)) && method === "PUT") {
      const p = r.pulls[m[1] - 1];
      if ((body.sha ?? body.expected_head_sha) !== p.head.sha) return no(409, "Head branch was modified");
      if (m[2] === "merge") Object.assign(p, { state: "closed", merged: true });
      return [200, {}];
    }
    if (at === "/git/trees") {
      if (body.tree.some((f) => f.path.startsWith(".github/workflows/")) && may.workflows !== "write") return no(403, "refusing to allow a GitHub App to update a workflow");
      const files = { ...r.objects.get(body.base_tree).files };
      for (const f of body.tree) if (f.sha === null) delete files[f.path]; else files[f.path] = f.content;
      return [201, { sha: put({ files }) }];
    }
    if (at === "/git/commits") return [201, { sha: put({ tree: body.tree, parents: body.parents, by: BOT, at: clock++ }) }];
    if (at === "/git/tags") return [201, { sha: put({ object: body.object, message: body.message }) }];
    if (at === "/git/refs") { const k = body.ref.slice(5); if (k.startsWith("tags/") && r.stale?.includes(body.sha)) return no(403, "Resource not accessible by integration"); if (r.refs.has(k)) return no(422, "Reference already exists"); r.refs.set(k, body.sha); return [201, {}]; }
    if ((m = /^\/git\/refs\/(.+)$/.exec(at)) && method === "PATCH") { r.refs.set(m[1], body.sha); return [200, {}]; }
    if (at === "/pulls") { r.pull(body); return [201, r.pulls.at(-1)]; }
    if ((m = /^\/pulls\/(\d+)$/.exec(at)) && method === "PATCH") return [200, Object.assign(r.pulls[m[1] - 1], body)];
    if (at === "/labels" || /^\/issues\/\d+\/(comments|labels)$/.test(at)) return [201, {}];
    if ((m = /^\/pulls\/(\d+)\/requested_reviewers$/.exec(at))) {
      if (may.members !== "read") return no(422, "Could not resolve to a node with the global id"); // GitHub hides the teams
      if (body.team_reviewers.some((t) => !r.teams.includes(t))) return no(422, "Reviews may only be requested from collaborators");
      r.pulls[m[1] - 1].asked = body.team_reviewers;
      return [201, {}];
    }
    if (at === "/deployments") { r.deployments.push(body); return [201, { id: 1 }]; }
    if (at === "/releases") { r.releases.push({ ...body, html_url: `https://github.com/acme/${name}/releases/tag/${body.tag_name}` }); return [201, r.releases.at(-1)]; }
    return no();
  };
  /** Opens a pull request. */
  r.pull = ({ title = "x", body = "", head, base = "main" }, by = BOT) => {
    const number = r.pulls.length + 1;
    r.pulls.push({ number, title, body, state: "open", draft: false, merged: false, user: { login: by }, base: { ref: base }, head: { ref: head, repo: { full_name: `acme/${name}` }, get sha() { return r.refs.get(`heads/${head}`); } }, html_url: `https://github.com/acme/${name}/pull/${number}` });
    return number;
  };
  return r;
}
