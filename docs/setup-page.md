# The setup page

An owner of your organization opens one link and clicks **Create GitHub App**, then **Install**. The
app's private key goes from GitHub into your own AWS KMS. Nobody downloads it or sees it.

The page is there by default until you have an app. `setup_page = false` leaves it out, and
[everything it does can be done by hand](#fallback-set-up-by-hand). Nothing depends on it once the app
is set up.

## Use it

1. Apply the module without `github.app_id`.
2. Sign in to GitHub as an owner of the organization, and open the module's `setup_url` output. Click
   **Continue on GitHub**, **Create GitHub App**, then **Install**. The page says when it all works.
3. Apply again. This removes the page and its URL.

The app's ID is saved in the SSM parameter `/github-access/<name>/app-id`, where `<name>` is
`aws-mgmt-github-access` unless you set `name`. The module finds it there and gives it as its `app_id`
output.

## How it works

It uses GitHub's own flow for this, called *registering an app from a manifest*:

1. The page sends GitHub the app's name and permissions.
2. The owner clicks **Create GitHub App**. GitHub sends the browser back to the page with a code that
   works once, for an hour.
3. The page trades the code for the app's key, encrypts it for KMS and loads it. It saves the App ID
   and sends the browser to GitHub's install page.
4. After the install, the page runs the same check that runs every hour, with a real token.

It is one Lambda function with a URL, in your AWS account: [`setup.tf`](../module/setup.tf) and
[`setup.mjs`](../module/src/setup.mjs). Nothing goes to Jumpstart.

| What | Where it is documented |
| --- | --- |
| GitHub's flow | [Registering a GitHub App from a manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) |
| Loading a key into KMS | [Importing key material](https://docs.aws.amazon.com/kms/latest/developerguide/importing-keys-conceptual.html) |
| Why KMS never takes a second key | [Special considerations for imported key material](https://docs.aws.amazon.com/kms/latest/developerguide/importing-keys-considerations.html) |
| Public Lambda URLs | [Control access to Lambda function URLs](https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html) |

The app's webhook is on from the start, because GitHub lets nobody turn one on later except by hand. It
points at this page, which ignores it, and then at nothing once the page is gone. A SIEM puts its own address
there with `set_webhook`. Until then GitHub's attempts just fail.

Others use the same flow: [RunsOn](https://runs-on.com/blog/self-serve-github-app-registration-with-manifests/),
which also keeps the app's credentials in your AWS account,
[Coolify](https://coolify.io/docs/applications/ci-cd/github/setup-app) and
[Backstage](https://backstage.io/docs/integrations/github/github-apps).

## Security

The URL is public until the second apply, because your browser has to reach it.

- **It can load one key, once.** KMS never takes a different key in the same place. After that the
  page does nothing, even before it is removed.
- **Only your organization's app counts.** It refuses an app with another owner.
- **It only goes on with a setup that began in the same browser,** and only that browser can run the
  check at the end.
- **Its role can load the key, but not sign with it.**
- **It logs the App ID and the key's fingerprint.** Never the key, the code or another secret. The key
  is in the function's memory for a moment.

Coolify's page once lacked the first three, and an attacker could
[put their own app in place of yours](https://github.com/coollabsio/coolify/security/advisories/GHSA-2hq9-8vx3-6vxv).
[`setup.test.mjs`](../module/test/setup.test.mjs) tests each of them here.

The page is never made when `github.app_id` is set, or when `setup_page` is `false`. So an update never
adds one to a company whose app ID is set or saved.

## When a setup stops halfway

| What you see | What to do |
| --- | --- |
| "Start again" | Open the setup link again, and use one browser from start to end |
| "GitHub didn't accept the code", or "The key wasn't stored" | Delete the app in your organization's settings, then open the setup link again |
| The app exists, but the browser never came back to the page | The same: delete it and start again |
| "One thing is left" | The key is loaded. Set `github.app_id` to the number the page shows, install the app from its settings, and apply |
| "Can't check from here" | Go on with the next step: the apply runs the same check |
| "Not ready yet" | Install the app on the organization, accept all its permissions, and reload |
| "Already set up" | There is nothing to do. To make a new app, see below |

The function's log, `/aws/lambda/<name>-setup-fn`, says what happened.

## Fallback: set up by hand

Use this when the page doesn't work, when GitHub has changed or stopped the flow, or when you don't
want a public URL. It needs a key file for a few minutes, and it ends in the same place.

1. Set `setup_page = false` and apply. The KMS key stays.
2. If the page made an app but didn't store its key, delete that app or use it in the next step.
3. [Create the app, load its key and install it](../README.md#by-hand), as the README says.
4. Set `github.app_id` to the number on the app's settings page, and apply. This always wins over the
   ID the page saved.

If step 3 says the KMS key already holds a key, add a name to `keys`, such as `["1", "2"]`, apply, and
load the new key into the new alias.

## Later

- **A new key for the same app** takes a key file, because GitHub makes one only in the app's
  settings. The README's [Replacing the key](../README.md#when-something-goes-wrong) has the steps.
- **A new app** can be made with the page. Until step 3 is done, what uses the old app doesn't work:
  1. Delete the saved ID: `aws ssm delete-parameter --name /github-access/aws-mgmt-github-access/app-id`
  2. Add a name to `keys` and apply.
  3. Open `setup_url`, and apply again when it says **All set**.
  4. Delete the old app on GitHub, and remove its name from `keys`.
- **If you remove the module**, delete that parameter yourself. Terraform doesn't manage it.
