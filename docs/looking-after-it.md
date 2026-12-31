# Looking after it

What to do when something leaks, breaks or gets lost.

| When | Do this |
| --- | --- |
| Someone may have the app's key | [Replace the key](#replace-the-key), now |
| A machine is lost, stolen or retired | [Cut off a machine](#cut-off-a-machine) |
| You don't know what leaked, and want everything to stop | [Stop everything](#stop-everything) |
| `<name>-<function>-errors-alarm` went off | [A function fails](#a-function-fails) |
| `<name>-changed-by-hand-alarm` went off | [Someone changed it by hand](#someone-changed-it-by-hand) |
| AWS has a new sign-in helper | [Update the helper](#update-the-helper) |

## Replace the key

About 10 minutes, with no pause: the old key works until the new one is loaded. You need to be an owner of the
organization on GitHub, and an admin of the AWS account that has the service.

1. **Make room for it.** Add a name to `keys` in the module, such as `keys = ["1", "2"]`, and apply. Everything goes on
   with the old key.
2. **Make the key.** Open the app's settings on GitHub, at
   `https://github.com/organizations/<your organization>/settings/apps/<the app>`, and click **Generate a private key**. It downloads a
   `.pem` file.
3. **Load it.** Open [AWS CloudShell](https://console.aws.amazon.com/cloudshell/home) in the service's account and region, upload the
   file with **Actions > Upload file**, and run this with the new name in the alias:

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/jumpstartsf/github-access-app/v1.0.0/setup/import-key.sh
   bash import-key.sh alias/aws-mgmt-github-access-2-kms
   ```

   The functions use the newest key that is loaded, from the next call on.
4. **Compare the fingerprint** the script prints with the one GitHub shows for the new key. Then delete the `.pem` file from
   your computer.
5. **Delete the old key on GitHub,** on the same page. From then on it is useless, wherever a copy is. If the key leaked, do this as
   soon as step 4 is done.
6. **Check** that a plan or another caller still gets its token. The hourly check does the same.
7. **Remove the old name** from `keys` and apply. KMS deletes the old key after 30 days.

Deleting a key doesn't end the tokens made with it. They run out within the hour. If the key was used by someone else, also
look at your organization's [audit log](https://docs.github.com/en/organizations/keeping-your-organization-secure/managing-security-settings-for-your-organization/reviewing-the-audit-log-for-your-organization).

## Cut off a machine

One merge. After that it can't sign in, and what it already has runs out. With `add_runner` it could add its own runners for
15 more minutes. With the older `manage_runners` it could add any for 75: 15 for its sign-in, and an hour for a token.

1. **Take its line out** of `machines`, and apply.
2. **Remove its runners** in your organization's settings, at
   `https://github.com/organizations/<your organization>/settings/actions/runners`. A runner that is already registered doesn't need the
   service to take jobs, so don't skip this.
3. **For a stolen machine, do step 2 again after that time,** and look for runners you don't know. Until then it could still add one.
   If you can't wait, [stop everything](#stop-everything).
4. **Change the secrets** of jobs that ran on it.

To give the machine access again, make it a new key: delete its folder and run `machine.py new`.

[`rehearse.yml`](https://github.com/jumpstartsf/github-access-app/actions/workflows/rehearse.yml) goes through step 1 on the dev copy every three
months, and its summary says what a machine could still do afterwards. It also changes the dev copy as a role that isn't in `deployers`, and waits for the
alarm.

## Stop everything

At once, for every caller. On GitHub, open `https://github.com/organizations/<your organization>/settings/installations`, click
**Configure** next to the app, and **Suspend**. From then on the app [can't reach anything your organization
owns](https://docs.github.com/en/apps/maintaining-github-apps/suspending-a-github-app-installation). Terraform, releases and
everything else that calls the service stop too, and its alarms go off within the hour. **Unsuspend** on the same page brings it
all back.

## A function fails

The alarm's description names the function. Its log, `/aws/lambda/<name>-<function>-fn` in CloudWatch, says what is wrong and what to
do about it: most often the app was uninstalled or suspended, its key was deleted on GitHub, or it lost a permission.

A new version can't cause this by itself. It has to get a real token before callers move to it.

## Someone changed it by hand

`/aws/events/<name>-changes` in CloudWatch has each change: who (`userIdentity`), what (`eventName`) and when.

- **You know why,** such as a colleague loading a new key: nothing to do.
- **You don't:** treat the app's key as leaked. [Suspend the app](#stop-everything), then sign the person or role out of AWS and find
  out how they got in. Run your Terraform apply, which puts back what they changed, [replace the key](#replace-the-key), and
  unsuspend.

## Update the helper

Machines sign in with [AWS's own helper](https://docs.aws.amazon.com/rolesanywhere/latest/userguide/credential-helper.html). `machine.py` names one
release of it and that release's checksums, and takes no other. For a new one, copy the version and the five checksums from that page
into [`machine.py`](../clients/machine.py). The dev copy signs in with it before the release.

## For whoever maintains the service itself

[CONTRIBUTING.md](../CONTRIBUTING.md) says how a change gets tested and released. A maintainer needs:

- to merge pull requests in this repo. Releases follow by themselves,
- to read the logs of the AWS account that has the dev copy, for when a test there fails,
- to have gone through this page once. Start with the dev copy.
