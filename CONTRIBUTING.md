# Working on it

| Folder | What it holds |
| --- | --- |
| `module/` | What a company installs: the Terraform, and the functions' code in `src/` |
| `setup/` | The script that loads the app's key into KMS |
| `dev/` | Jumpstart's own dev copy |
| `e2e/` | Tests of the dev copy, with the real GitHub and AWS |
| `docs/` | [The setup page](docs/setup-page.md): how it works, and the fallback |

## Tests on your machine

They need Node 22 or newer and Terraform, and no account:

```bash
node --test module/test/*.test.mjs setup/*.test.mjs
terraform -chdir=module init -backend=false && terraform -chdir=module test
```

GitHub and KMS are simulated in `module/test/world.mjs`. The signature is checked for real.

## From a merge to a release

1. **Pull request:** `ci.yml` runs the tests above. It has no access to AWS.
2. **Dev:** after the merge, `release.yml` deploys that commit to the dev copy, which has an app of
   its own.
3. **Tests:** `e2e/` calls every function as its real caller would. It changes only
   `github-access-app-test` and one test team, and puts back what it changes. It also checks what has
   to fail: a plan asking for admin, a caller signing by itself, a repo that is off limits.
4. **Release:** only if all of that passed. The pull request's title sets the version: `feat:` is
   minor, `feat!:` major, anything else a patch. Title it `fix(security):` when it closes a
   vulnerability that companies have. Jumpstart's own copy of the service creates the tag, so
   this repo holds no GitHub key.

If a test fails, nothing is released until a later merge passes. The tests also run every night.

The setup page (`setup.mjs`, `setup.tf`) needs a person's clicks, so the pipeline tests it only with a
simulated GitHub and KMS. To try it for real, the dev deploy also runs a second copy,
`aws-dev-github-access-new`, which starts with no app. Open the `setup_url` it prints, and install the
app on `github-access-app-test` only. To start over, follow
[A new app](docs/setup-page.md#later).

## Adding a function

Add it to `functions.mjs`, its name to the `functions` variable and its description to `main.tf`. Give it as little as its job needs. When a job only needs one change made, such as opening
a pull request, let the function make it and give no token, as `pull-request.mjs` does. Then add a test in `e2e/` for what it does
and for what it has to refuse.
