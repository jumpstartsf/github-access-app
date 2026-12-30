# github-access-app

One GitHub app per company, owned by that company, with its private key in the
company's own AWS. Terraform plans, applies and other jobs each get only their part of
what the app can do, for an hour at most.

It is part of [Jumpstart](https://app.sundeepbath.com), and works without it.

> **Status:** being built. It covers Terraform plans and applies. Opening pull requests,
> creating release tags, CI runners and monitoring come next.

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

- **AWS decides who may call what.** A caller is an IAM role, and it gets
  `lambda:InvokeFunction` on one function.
- **A request can't ask for more.** Each function's permissions are fixed in
  [`functions.mjs`](module/src/functions.mjs), and a function refuses any setting sent to it.
- **Each token is on record.** The function's log has when, and with which permissions,
  never the token.

## Use it

```hcl
module "github_access" {
  source = "git::https://github.com/jumpstartsf/github-access-app.git//module?ref=v1.0.0" # an exact release

  github = { org = "acme", app_id = 123456 }
  functions = {
    read_settings   = { callers = ["terraform-plan-role"] }
    change_settings = { callers = ["terraform-apply-role"] }
  }
}
```

1. **Create the app** in your organization's settings, with these permissions, and install
   it. Organization: Administration, Members and Custom repository roles. Repository:
   Administration, Contents, Environments and Variables. All read and write, and Actions
   read only. It needs no webhook.
2. **Apply the module.** Leave `app_id` out if there is no app yet.
3. **Load the key.** Make a private key in the app's settings, upload the `.pem` file to
   [AWS CloudShell](https://console.aws.amazon.com/cloudshell/home) in the same account and
   region, and run:

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/jumpstartsf/github-access-app/v1.0.0/setup/import-key.sh
   bash import-key.sh alias/aws-mgmt-github-access-1-kms
   ```

A job then gets a token with:

```bash
aws lambda invoke --function-name aws-mgmt-github-access-read-settings-fn --qualifier live out.json
```

`out.json` holds `token`, `expires_at` and `permissions`. Mask the token before you print anything.

## When something goes wrong

- **A new version can't break what works.** It has to get a real token before callers move
  to it. If it can't, the apply fails and the old version stays.
- **An alarm within the hour.** Every function is checked each hour, and
  `<name>-<function>-errors-alarm` goes off when someone uninstalls the app, deletes its key
  or takes a permission away. The function's log says what to do. Name an SNS topic in
  `alarm_actions` to be told.
- **Replacing the key** needs no pause: add a name to `keys` (`["1", "2"]`), load the new key
  into the new alias, then remove the old name and delete the old key on GitHub.
- **A lost key** is no loss: make another in the app's settings.

## What to know first

- **Your AWS account guards your GitHub.** Whoever can change these functions, or administers
  their account, can act as the app. Put it in an account few people can change, such as the
  management account.
- **A plan can read what `read_settings` can.** Code in a pull request runs in the plan job, so
  it could take that token for its hour.
- **Cost:** [$1 a month](https://aws.amazon.com/kms/pricing/) for the key, plus KMS's small charge per
  signature. The functions fit in [Lambda's free tier](https://aws.amazon.com/lambda/pricing/).

## Work on it

[CONTRIBUTING.md](CONTRIBUTING.md) has the tests, the dev copy and how releases work. Report a
vulnerability as [SECURITY.md](SECURITY.md) says.

[Elastic License 2.0](LICENSE)
