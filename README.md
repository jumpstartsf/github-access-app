# github-access-app

One GitHub app per company, owned by that company, with its private key in the
company's own AWS. Terraform plans, applies and other jobs each get only their part of
what the app can do, for an hour at most.

It is part of [Jumpstart](https://sundeepbath.com), and works without it.

> **Status:** being built. It covers Terraform plans and applies, pull requests and release
> tags, self-hosted runners, monitoring, security logs and access requests.

## Why

A GitHub app has one private key, and whoever has it can do everything the app can. So
the usual advice is one app per job, and a company ends up with several apps to install,
with keys in CI secrets.

Here the key goes into AWS KMS, which signs with it and gives it to nobody. Small Lambda
functions sit in front of it, one per job:

| Function | What a caller gets | Meant for |
| --- | --- | --- |
| `read_settings` | A token that reads the organization's settings and repos | Terraform plans, drift checks |
| `change_settings` | A token that changes them. The only one with admin | Terraform applies on `main` |
| `add_runner` | No token that changes anything. It adds a runner for one job, with the labels you gave that machine, and removes it | The machines that run your jobs |
| `manage_runners` | A token that adds and removes any of the organization's self-hosted runners | Programs from before `add_runner`, such as Jumpstart's before v1.57 |
| `read_activity` | A token that reads workflow runs, pull requests, code, runners and what GitHub bills | A service that watches them |
| `move_waiting_jobs` | No token. It asks a repo's own workflow to run a waiting run's jobs on GitHub's runners | The same service |
| `read_security` | A token that reads who is in the organization, its apps, and how its repos are protected. No code | A SIEM |
| `set_webhook` | No token. It points the app's webhook at your own receiver | The same SIEM |
| `request_access` | No token. It files a request for access as an issue, and reads what a page for them shows | The page where people ask for access |
| `open_pull_request` | No token. It opens the pull request, updates it or closes it | Bots that keep a repo up to date |
| `merge_pull_request` | No token. It merges a pull request `open_pull_request` opened that only moves Jumpstart's releases, once every check has passed | Repos that take updates without a person. Leave it out where a person should merge |
| `tag_release` | No token. It tags the release and publishes it | The workflow that releases |

- **AWS decides who may call what.** A caller is an IAM role, and it gets
  `lambda:InvokeFunction` on one function.
- **A request can't ask for more.** Each function's permissions are fixed in
  [`functions.mjs`](module/src/functions.mjs), and one that gives a token takes no settings at all.
- **Six do the work themselves,** so no token that writes code leaves AWS for them. [What they
  refuse](#what-the-ones-without-a-token-refuse) is more than GitHub's permissions can say.
- **Everything is on record.** The function's log has each token's time and permissions, and each
  pull request and tag. Never a token, or what is in a file.

[How it works, and why it is safe](docs/how-it-works.md) has the architecture, the permissions and networking of
each function, and what you trust each caller with.

## Use it

```hcl
module "github_access" {
  source = "git::https://github.com/jumpstartsf/github-access-app.git//module?ref=v1.0.0" # an exact release

  github = { org = "acme" }
  functions = {
    read_settings     = { callers = ["terraform-plan-role"] }
    change_settings   = { callers = ["terraform-apply-role"] }
    open_pull_request = { callers = ["upkeep-role"] }  # leave out what you don't use
    tag_release       = { jobs = ["repo:acme/web:environment:release"] }
  }
}
```

Then make the app and load its key. It takes two clicks, and no key file.

### With the setup page

1. **Apply the module.**
2. **Open its `setup_url` output** as an owner of the organization. Click **Continue on GitHub**, then
   **Create GitHub App**, then **Install**. The key goes from GitHub into KMS, and the page says when
   everything works.
3. **Apply again.** This removes the page. The app's ID is saved in the SSM parameter
   `/github-access/<name>/app-id`, where the module finds it, and in its `app_id` output.

The page's URL is public until that second apply. `setup_page = false` leaves the page out.
[The setup page](docs/setup-page.md) says how it works, what keeps it safe, what to do when a setup stops
halfway, and the fallback.

### By hand

The fallback, or for when you don't want a public page:

1. **Create the app** in your organization's settings, with these permissions, and install
   it. Organization: Administration, Members and Custom repository roles. Repository:
   Administration, Contents, Environments and Variables. All read and write, and Actions
   read only. `read_activity` adds nothing but Pull requests and the organization's Self-hosted runners, read only,
   and `move_waiting_jobs` needs Deployments, read and write. `open_pull_request` and `merge_pull_request` also need Pull requests and Workflows, read and write, and
   `tag_release` needs Pull requests, read only. `add_runner` and `manage_runners` need the organization's Self-hosted
   runners, read and write. `read_security` adds nothing, and `request_access` needs Issues, read and write. `set_webhook` needs the webhook on, with any URL and
   the events Member, Membership, Organization, Repository, Repository ruleset, Branch protection rule, Team
   and Deploy key. Without it, turn the webhook off.
2. **Apply the module** with `setup_page = false`.
3. **Load the key.** Make a private key in the app's settings, upload the `.pem` file to
   [AWS CloudShell](https://console.aws.amazon.com/cloudshell/home) in the same account and
   region, and run:

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/jumpstartsf/github-access-app/v1.0.0/setup/import-key.sh
   bash import-key.sh alias/aws-mgmt-github-access-1-kms
   ```

4. **Set `app_id`** in `github` to the App ID on the app's settings page, and apply again.

`callers` are IAM roles you have. `jobs` are GitHub Actions jobs, by the subject they sign in to AWS
with: the module makes one role for them, `<name>-<function>-job-role`, which can call that function
and nothing else. It needs GitHub's OIDC provider in the account. Let an environment in, as here, and
have it deploy from `main` only.

`partners` let a service of another company in, such as one that watches your repos and keeps them up to
date. Name the one role it calls from and the external ID it uses for you:

```hcl
open_pull_request = { partners = [{ role_arn = "arn:aws:iam::111122223333:role/upkeep-role", external_id = "<from the partner>" }] }
```

It gets a role of its own, `<name>-partner-role`, that can call the functions you name it in and nothing
else. It never gets your key. Take a line out and that access is gone. Four functions take the same
`partners`:

- `open_pull_request` gives it no token, and can't merge.
- `merge_pull_request` lets it merge what it opened there, once every check has passed.
- `read_activity` gives it a token that can read, code included, and change nothing.
- `move_waiting_jobs` gives it no token.

`accounts` are IAM roles in your other AWS accounts, by ARN, such as a SIEM's in the account that keeps your
logs. They share a role made for them, `<name>-siem-role`, and take it on to call. Only `read_security` and
`set_webhook` take them.

`machines` are computers outside AWS, such as an office PC that runs GitHub Actions jobs, or the server of
your access page. Only `add_runner`, `manage_runners` and `request_access` take them, and each lets its own machines
call it and nothing else. See [A machine outside AWS](#a-machine-outside-aws).

A job then gets a token with:

```bash
aws lambda invoke --function-name aws-mgmt-github-access-read-settings-fn --qualifier live out.json
```

`out.json` holds `token`, `expires_at` and `permissions`. Mask the token before you print anything.

The others take what to do, and answer with what they did:

```bash
aws lambda invoke --function-name aws-mgmt-github-access-tag-release-fn --qualifier live --cli-binary-format raw-in-base64-out \
  --payload '{"repository": "web", "tag": "v1.2.0", "commit": "<40 characters>"}' out.json
```

| `open_pull_request` | |
| --- | --- |
| `repository`, `title`, `body` | The repo's name without its owner, and the pull request's text |
| `branch` | Starts with `jumpstart/`. An open pull request from it is updated |
| `commit` | The commit of the default branch to build on |
| `files` | `[{ "path": "web/Dockerfile", "content": "..." }]`, each one whole. [Which ones](#what-the-ones-without-a-token-refuse) |
| `labels` | Optional: `High Priority`, `Security` or `access-request` |
| `review_teams` | Optional: teams to ask for a review when it opens, by the names in their GitHub addresses. `asked` in the answer is false when GitHub wouldn't, such as when a team has no access to the repo, and `why_not_asked` says why |
| `replaces` | Optional: the number of an older pull request of its own to close |

To close a pull request it opened, send only `repository`, `close` with its number, and `body` with the reason.

| `merge_pull_request` | |
| --- | --- |
| `repository`, `number`, `commit` | The pull request, and its latest commit |

The answer has `merged`. When it is false, `waiting` says what for: ask again later. When the branch is
behind the default one, this brings it up to date first.

| `move_waiting_jobs` | |
| --- | --- |
| `repository`, `run` | The run's number, from its address |

The repo needs a workflow that starts on `deployment` and calls
[`runner-fallback.yml`](https://github.com/jumpstartsf/reusable-workflows/blob/main/docs/workflows.md#runner-fallbackyml). `asked` in the answer is
false when the run is over or has moved already.

| `add_runner` | |
| --- | --- |
| `name`, `label` | Adds a runner with that label. The name is the label, a dot, the machine's name, a dash and 8 of `0-9a-f`. `config` in the answer starts [GitHub's runner](https://github.com/actions/runner) for one job: `./run.sh --jitconfig <config>` |
| `remove` | Or the number of one of its runners. `removed` in the answer is false while it is on a job |
| nothing | Gives a token that lists the organization's runners, and can't change them |

| `tag_release` | |
| --- | --- |
| `repository`, `tag`, `commit` | The tag looks like `v1.2.3` |
| `hotfix`, `message` | Optional: the number of the hotfix's pull request, and a message for the tag |
| `move_major` | Optional: `true` also moves `v1` to this release |
| `proof` | Optional for now: the job's [token from GitHub](https://docs.github.com/en/actions/reference/security/oidc), asked for with the audience `github-access-app`. It shows which repo the job runs in |

| `request_access` | |
| --- | --- |
| `repository`, `title`, `body` | Files the issue, with the label `access-request`. `body` has one <code>```yaml access-request</code> block, for [the workflow](https://github.com/jumpstartsf/reusable-workflows/blob/main/docs/workflows.md#access-requestyml) that reads it |
| `repository`, `config` | Or the path of a `jumpstart.yaml`: the answer has its text |
| `repository`, `list` | Or `"requests"`: the answer has the newest 100 `access-request` issues and pull requests, and whether an open one is approved |

It believes the page about who is asking, so the page has to check that.

| `set_webhook` | |
| --- | --- |
| `url` | The URL of a Lambda function of yours |
| `secret` | What GitHub signs each delivery with: 32 or more letters, digits, `-` and `_` |
| `replace` | Optional: `true` sends the secret even when the URL is right already |

The answer has `changed`, `last_delivery`, the time of the newest delivery, and `app`, the app's name in
GitHub's addresses, which is how the SIEM knows a change that came through it. GitHub lets an app change the
address of its webhook but not turn it on, so this refuses while it is off in the app's settings.

When one won't do what you ask, the answer is `{ "refused": "why" }`. Check for it: to AWS the call
worked, so that a refusal never sets off the alarm. A real failure is an error of the function.

## A machine outside AWS

A machine signs in to AWS with a certificate, through [IAM Roles
Anywhere](https://docs.aws.amazon.com/rolesanywhere/latest/userguide/introduction.html). It holds no AWS key and
no GitHub key. All it can do is call the one function that lists it.

1. **On the machine**, with Python 3, OpenSSL and curl, make its key and get [AWS's sign-in
   helper](https://docs.aws.amazon.com/rolesanywhere/latest/userguide/credential-helper.html). The key stays there. The command prints a
   certificate, one line that isn't a secret:

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/jumpstartsf/github-access-app/v1.4.0/clients/machine.py
   python3 machine.py helper
   python3 machine.py new keys office-pc
   ```

2. **List the certificate**, and apply:

   ```hcl
   add_runner = { machines = { office-pc = "MIIB..." }, labels = { office-pc = ["acme-office"] } }
   ```

3. **Call the function** from the machine's own program, with its line in the module's `machines` output:

   ```python
   import machine
   office = machine.Machine("keys", "<the line>")
   office.call({"name": "acme-office.office-pc-0123abcd", "label": "acme-office"})
   ```

   [What it takes and answers](#by-hand). For a function that gives a token, `python3 machine.py token keys "<the line>"` prints it.

A certificate lasts ten years. Take a machine off the list and it can't sign in again. What it already has
runs out within 15 minutes, or 75 where the function gives it a token. If one is lost or stolen, follow [these
steps](docs/looking-after-it.md#cut-off-a-machine).

## What the ones without a token refuse

**`open_pull_request`** can't merge, approve, or push to any branch outside `jumpstart/`. It builds only
on a commit of the default branch, and leaves a branch alone once someone else pushed to it. Your CI runs a
pull request before anyone reviews it, so it takes only these files:

- workflows and Terraform, where only the release of Jumpstart's own code may change, to a newer one of the
  same major version,
- `package.json`, where only the versions of what it already has may change,
- lock files, `go.mod` and Dockerfiles,
- `jumpstart.yaml`, and the records of access reviews.

**`merge_pull_request`** merges only what `open_pull_request` opened, at the exact commit you name, and
only while every commit in it is the app's own, signed by GitHub. All it may do is move Jumpstart's
releases to newer ones: a person merges the rest. Every workflow has to be done and passed. GitHub's rules for the default branch still hold, so where that branch needs a review, it waits for one.

**`move_waiting_jobs`** can't start any other workflow. It makes a deployment record that is always the same
but for the run's number, and the workflow checks again that no job is running before it moves the run.

**`add_runner`** knows which machine asks, because each has an alias in AWS that only it may call. It adds a
runner only with that machine's labels and name, and removes no other machine's. So a stolen key can't
take jobs meant for GitHub's runners, or for your other machines' labels.

**`request_access`** opens no other kind of issue, and reads no file but a `jumpstart.yaml`. It gives no access: a
pull request does, once the people your policy names approve it.

**`set_webhook`** takes only the address of a Lambda function, and can't choose the events. The answer never has the
secret in it.

**`tag_release`** releases only repos whose jobs you listed, and with a job's `proof`, only the repo that
job runs in. `releases = { deploy = ["api"] }` lets the jobs of `deploy` release `api` too. It never moves a release or tags an older version than the newest. It tags only:

- a commit on the default branch, or
- a hotfix: the latest release plus one pull request, and nothing else that is waiting. It needs as
  many approvals of that exact commit as the default branch asks for, by people who didn't write
  it, one of them an admin. GitHub has to know who wrote each commit.

## When something goes wrong

- **A new version can't break what works.** It has to get a real token before callers move
  to it. If it can't, the apply fails and the old version stays.
- **An alarm within the hour.** Every function is checked each hour, and
  `<name>-<function>-errors-alarm` goes off when someone uninstalls the app, deletes its key
  or takes a permission away. The function's log says what to do. Name an SNS topic in
  `alarm_actions` to be told.
- **An alarm when someone changes it by hand.** With `deployers = ["<the role your Terraform applies with>"]`,
  `<name>-changed-by-hand-alarm` goes off within minutes of anyone else changing the functions, the key, their roles or
  this watch itself. `/aws/events/<name>-changes` in CloudWatch says who and what. It needs an all-region
  [CloudTrail trail](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-create-and-update-a-trail.html)
  in the account, and costs up to $0.40 a month.
- **Replacing the key** needs no pause. [The steps](docs/looking-after-it.md#replace-the-key).
- **To stop everything at once,** suspend the app on GitHub. [How](docs/looking-after-it.md#stop-everything).
- **A lost key** is no loss: make another in the app's settings.

## What to know first

- **Your AWS account guards your GitHub.** Whoever can change these functions, or administers
  their account, can act as the app. Put it in an account few people can change, such as the
  management account, and set `deployers` to hear of it when someone does.
- **A plan can read what `read_settings` can.** Code in a pull request runs in the plan job, so
  it could take that token for its hour. So whoever can push a branch to your
  infrastructure repo can read the code of every repo the app is on. A plan needs that: GitHub shows how a repo
  merges only to a token that can read its code.
- **Cost:** [$1 a month](https://aws.amazon.com/kms/pricing/) for the key, plus KMS's small charge per
  signature. The functions fit in [Lambda's free tier](https://aws.amazon.com/lambda/pricing/).

## Work on it

[CONTRIBUTING.md](CONTRIBUTING.md) has the tests, the dev copy and how releases work. Report a
vulnerability as [SECURITY.md](SECURITY.md) says.

[Elastic License 2.0](LICENSE)
