# How it works, and why it is safe

One GitHub app per organization, one private key in AWS KMS, and one small Lambda function for each job.
AWS decides who may call which function, and GitHub holds each token to that function's permissions.

- [The parts](#the-parts)
- [One call](#one-call)
- [What each function may do](#what-each-function-may-do)
- [Networking](#networking)
- [Why a caller can't get more](#why-a-caller-cant-get-more)
- [What you trust, and with what](#what-you-trust-and-with-what)

## The parts

```mermaid
flowchart TB
  jobs["GitHub Actions jobs"]
  partner["A partner's service"]
  machine["A machine outside AWS"]
  siem["A SIEM in another account"]
  subgraph aws["Your AWS account"]
    rj["CI and job roles"]
    rp["Partner role"]
    rm["A role for each machine"]
    rs["SIEM role"]
    subgraph fns["The functions"]
      fj["read_settings<br/>change_settings<br/>tag_release"]
      fp["read_activity<br/>open_pull_request<br/>merge_pull_request<br/>move_waiting_jobs"]
      fm["add_runner<br/>manage_runners<br/>request_access"]
      fs["read_security<br/>set_webhook"]
    end
    kms["KMS: the app's private key"]
    logs["Logs and alarms"]
  end
  github["GitHub: the app, installed on your organization"]
  jobs -- "an identity GitHub signed" --> rj
  partner -- "its role and your external ID" --> rp
  machine -- "its own certificate" --> rm
  siem -- "its role" --> rs
  rj --> fj
  rp --> fp
  rm --> fm
  rs --> fs
  fns -- "ask for a signature" --> kms
  fns -- "write" --> logs
  fns -- "HTTPS" --> github
```

Only the functions you list exist. Each has a role of its own, a log and an alarm. The Terraform is in
[`main.tf`](../module/main.tf).

## One call

```mermaid
sequenceDiagram
  participant C as Caller
  participant A as AWS
  participant F as Function
  participant K as KMS
  participant G as GitHub
  C->>A: Signs in: a job identity, a role or a certificate
  A-->>C: A sign-in for an hour or less
  C->>A: Calls one function's live version
  A->>F: Only if the caller's role may
  F->>F: Refuses input it doesn't know
  F->>K: Asks for a signature
  K-->>F: Only for the functions' own roles
  F->>G: Signs in as the app, for 8 minutes
  G-->>F: A token with this function's permissions
  alt The function gives a token
    F-->>C: The token, for an hour at most
  else The function does the work
    F->>G: Does it in one repo, then ends the token
    F-->>C: What it did
  end
```

A new version of a function has to get a real token before callers move to it.

## What each function may do

This is the most a function can use. A request gets only what it needs of it: a pull request that changes no
workflow can't touch one. The list is in [`functions.mjs`](../module/src/functions.mjs).

| Function | Changes | Reads | Reaches | Gives a token |
| --- | --- | --- | --- | --- |
| `read_settings` | Nothing | Organization administration, members, custom roles, repo administration, environments, variables, actions | Every repo of the app | Yes |
| `change_settings` | Organization administration, members, custom roles, repo administration, contents, environments, variables | Actions | Every repo of the app | Yes |
| `add_runner` | The organization's self-hosted runners | | One machine's runners | Only one that lists runners |
| `manage_runners` | The organization's self-hosted runners | | The organization | Yes |
| `read_activity` | Nothing | Actions, contents, pull requests, runners, organization administration | Every repo of the app | Yes |
| `read_security` | Nothing | Organization administration, members, repo administration | Every repo of the app | Yes |
| `open_pull_request` | Contents, pull requests, workflows | Members, to ask a team for a review | One repo | No |
| `merge_pull_request` | Contents, pull requests, workflows | Actions | One repo | No |
| `move_waiting_jobs` | Deployments | Actions | One repo | No |
| `tag_release` | Contents | Pull requests | One repo | No |
| `request_access` | Issues | Contents, pull requests | One repo | No |
| `set_webhook` | The app's own webhook address | | The app | No |

AWS also calls each function once an hour to check it. That call gives nobody a token.

## Networking

There is no server, port or URL to reach, apart from [the setup page](setup-page.md) until you have an app. A
function is called through AWS's Lambda API, which refuses a call that isn't signed by a role allowed to make
it.

| Connection | Opened by | Protected by |
| --- | --- | --- |
| Caller to AWS | The caller, outward. Nothing on its side listens | TLS, and AWS's check of the signature. Lambda's API [requires TLS 1.2](https://docs.aws.amazon.com/lambda/latest/dg/security-infrastructure.html) |
| Function to KMS | The function | TLS, and the function's own role |
| Function to GitHub | The function | TLS to `api.github.com`, which is fixed in [`github.mjs`](../module/src/github.mjs) |
| Token to caller | It is the answer to the call | The same TLS connection. It is never stored or logged |

The functions aren't in a VPC. Calls go through AWS's API with or without one, so it wouldn't change who can
call. It would limit where a function can connect to, for the price of a gateway to reach GitHub. The code has no
npm packages, only Node and the AWS SDK that Lambda provides.

GitHub doesn't tie a token to an address: until it ends, whoever has it can use it from anywhere.

## Why a caller can't get more

1. **The key can't be taken.** In KMS there is [no way to view or export
   it](https://docs.aws.amazon.com/kms/latest/developerguide/data-protection.html), and an imported key [can't be
   swapped for another](https://docs.aws.amazon.com/kms/latest/developerguide/importing-keys-considerations.html).
2. **Only the functions can sign with it.** The key's policy denies signing to everyone else, admins included, and
   [a deny wins over any allow](https://docs.aws.amazon.com/IAM/latest/UserGuide/AccessPolicyLanguage_EvaluationLogic.html).
3. **A request can't add a permission.** They are constants in the code. A function that gives a token accepts no
   input.
4. **GitHub holds the token to them.** It [ends after an
   hour](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
   and can't make another. If it ever came with more than the function asked for, the function would end it and fail.

| Someone tries to | What stops it |
| --- | --- |
| Get admin from a plan | The plan's role may call `read_settings`, and not `change_settings` |
| Sign in from a fork or another repo | A job role names the exact repo, and its environment or branch. The module refuses wildcards and pull requests |
| Sign as the app without a function | The key's policy |
| Use a version that hasn't been checked | Callers may use only `live`, which moves after the check |
| Use a partner's access to one organization for another | [The external ID](https://docs.aws.amazon.com/IAM/latest/UserGuide/confused-deputy.html), different for each |
| Run jobs for another label from a machine | `add_runner` takes the machine's name from the AWS alias that only it may call, and its labels from Terraform |
| Use another machine's certificate | [A trust anchor for each machine](https://aws.amazon.com/blogs/security/planning-for-your-iam-roles-anywhere-deployment), whose authority's key is thrown away when it is made |

This rests on AWS and GitHub doing what they document, and on the people below. It says a caller can't get more
than its function gives. What a function gives can still do harm in the wrong hands, so choose its callers with
the next table.

## What you trust, and with what

| Who | What they could do |
| --- | --- |
| Admins of the AWS account | Change the functions or the key's policy, and so act as the app |
| Owners of the GitHub organization | Make another key for the app, outside KMS |
| Callers of `change_settings` | Everything an organization admin can, such as adding an owner. Let in only jobs of a protected `main` |
| Callers of `read_settings` | Read the settings of every repo the app is on, and its workflow runs with their logs, for the token's hour. No code. GitHub shows how a repo merges only to a token that can write code, so a plan can't see that |
| A partner with `read_activity` | Read the code and workflow runs of every repo the app is on, for the token's hour |
| A partner with `open_pull_request` | Propose a change to [a few kinds of file](../README.md#what-the-ones-without-a-token-refuse). Your CI runs it before you review it, and a new library or Dockerfile is code too, so give pull request jobs no secrets they don't need |
| A partner with `merge_pull_request` | Move your repos to a newer release of Jumpstart's code once the checks pass. Leave it out where a person should decide |
| Jobs of `tag_release` | Release a repo whose jobs you listed, by the rules in [the README](../README.md#what-the-ones-without-a-token-refuse) |
| Machines of `add_runner` | Run the jobs that ask for their labels, and see those jobs' secrets. Use runner groups to limit which repos your runners serve |
| Machines of `manage_runners` | Add a runner with any label, and remove any. Protect the machine as you would the secrets of the jobs it runs, and use runner groups to limit which repos your runners serve |

To take access away, remove the caller and apply. A token it already has works until it runs out. A machine can
use the sign-in it has for up to 15 more minutes, so where that gives it a token, allow 75 minutes in all.

The function's log has each token's time and permissions, but not which caller asked. For that, turn on
[CloudTrail data events](https://docs.aws.amazon.com/lambda/latest/dg/with-cloudtrail.html) for these functions.
