// What each function may ask GitHub for. This is the whole list: a caller picks a
// function, and AWS decides which ones it may call. Nothing in a request can add
// a permission.
import * as accessRequest from "./access-request.mjs";
import * as fallback from "./fallback.mjs";
import * as merge from "./merge.mjs";
import * as pullRequest from "./pull-request.mjs";
import * as release from "./release.mjs";
import * as runner from "./runner.mjs";
import * as webhook from "./webhook.mjs";

const settings = (level) => ({
  organization_administration: level,
  members: level,
  organization_custom_roles: level,
  administration: level,
  contents: level,
  environments: level,
  actions_variables: level,
  // GitHub shows a private repo's environments only to an app that can read Actions.
  actions: "read",
});

export const FUNCTIONS = {
  // Pull request plans and the nightly check. It can't change anything. It can read code only
  // because GitHub shows how a repo merges just to a token that can, and without that every plan
  // would want to change it.
  read_settings: { gives: "token", permissions: settings("read") },
  // Terraform applies. The only one with admin.
  change_settings: { gives: "token", permissions: settings("write") },
  // Machines that run the organization's jobs. Each adds runners for its own labels only, and
  // gets a token that can list runners and nothing else.
  add_runner: { gives: "work", as: "machine", permissions: runner.permissions(), read: runner.read, needs: runner.permissions, work: runner.work, logged: runner.logged, check: (org) => `/orgs/${org}/actions/runners?per_page=1` },
  // The same for programs from before add_runner. Its token adds and removes any runner.
  manage_runners: { gives: "token", permissions: { organization_self_hosted_runners: "write" }, check: (org) => `/orgs/${org}/actions/runners?per_page=1` },
  // A service that watches runs, pull requests, runners and what GitHub bills. It can read
  // the code, and can't change anything.
  read_activity: { gives: "token", permissions: { actions: "read", contents: "read", pull_requests: "read", organization_self_hosted_runners: "read", organization_administration: "read" } },

  // A SIEM: who owns the organization, which apps it has, and how its repos are protected.
  // No code.
  read_security: { gives: "token", permissions: { organization_administration: "read", members: "read", administration: "read" } },

  // These do the work themselves, and give no token. permissions is the most one
  // request can use: each gets a token for one repo, with what it needs.
  open_pull_request: { gives: "work", permissions: { contents: "write", pull_requests: "write", workflows: "write", members: "read" }, read: pullRequest.read, needs: pullRequest.permissions, work: pullRequest.work },
  // Merges only what open_pull_request opened, once every check passed.
  merge_pull_request: { gives: "work", permissions: merge.permissions(), read: merge.read, needs: merge.permissions, work: merge.work },
  // Runs a waiting run's jobs on GitHub's runners, through the repo's own workflow.
  move_waiting_jobs: { gives: "work", permissions: fallback.permissions(), read: fallback.read, needs: fallback.permissions, work: fallback.work },
  tag_release: { gives: "work", jobs: true, permissions: { contents: "write", pull_requests: "read" }, read: release.read, needs: release.permissions, work: release.work },
  // A page where people ask for access: files the request, and reads what it needs to show.
  request_access: { gives: "work", permissions: { contents: "read", issues: "write", pull_requests: "read" }, read: accessRequest.read, needs: accessRequest.permissions, work: accessRequest.work, logged: accessRequest.logged },
  // Points the app's webhook at the SIEM's receiver. It uses no permission: only the app itself may.
  set_webhook: { gives: "work", as: "app", permissions: {}, read: webhook.read, work: webhook.work },
};

/** What the app tells its webhook about, and only a SIEM listens. */
export const APP_EVENTS = ["member", "membership", "organization", "repository", "repository_ruleset", "branch_protection_rule", "team", "deploy_key"];

/** What the one app asks for when it is created: the most any function needs. */
export const APP_PERMISSIONS = Object.values(FUNCTIONS).reduce((all, { permissions }) => {
  for (const [name, level] of Object.entries(permissions)) if (all[name] !== "write") all[name] = level;
  return all;
}, {});
