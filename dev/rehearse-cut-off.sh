#!/usr/bin/env bash
# Rehearses cutting off a machine (docs/looking-after-it.md) on the dev copy: adds a
# spare machine, takes it off the list again, and checks what it can still do. The
# tests' own machine stays, so this ends where it began. rehearse.yml runs it, after
# terraform init.
set -euo pipefail
cd "$(dirname "$0")/.."

folder=$(mktemp -d)
trap 'rm -rf "$folder"' EXIT
fail() { echo "::error::$1"; exit 1; }
say() { echo "$1" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
apply() { terraform -chdir=dev apply -no-color -auto-approve -lock-timeout=5m; }
# As the spare machine, with nothing of this job's own sign-in.
spare() { env -i PATH="$PATH" HOME="$folder" "$@"; }
sign_in() {
  spare clients/aws_signing_helper credential-process --certificate "$folder/keys/machine.crt" --private-key "$folder/keys/machine.key" \
    --region "$region" --trust-anchor-arn "$anchor" --profile-arn "$profile" --role-arn "$role" --session-duration 900
}
github() { curl -sS -o /dev/null -w '%{http_code}' -X "$1" -H "Authorization: Bearer $token" "https://api.github.com$2"; }

python3 clients/machine.py helper >/dev/null
certificate=$(python3 clients/machine.py new "$folder/keys" spare)
TF_VAR_test_machine=$(dev/test-machine.sh)
export TF_VAR_test_machine
TF_VAR_spare_machine=$certificate apply
settings=$(terraform -chdir=dev output -json machines | jq -r .spare)
IFS=, read -r region anchor profile role function <<<"$settings"

# AWS takes a moment to know a new role or certificate everywhere.
for try in {1..12}; do
  if token=$(spare python3 clients/machine.py token "$folder/keys" "$settings" 2>"$folder/why"); then break; fi
  [ "$try" -lt 12 ] || { apply; fail "The spare machine never got a token: $(cat "$folder/why")"; }
  sleep 5
done
echo "::add-mask::$token"
session=$(sign_in)
for secret in SecretAccessKey SessionToken; do echo "::add-mask::$(jq -r ".$secret" <<<"$session")"; done
say "- The spare machine got a token."

apply
removed=$SECONDS
until ! sign_in >/dev/null 2>"$folder/why"; do
  [ $((SECONDS - removed)) -lt 120 ] || fail "The spare machine can still sign in, 2 minutes after it was taken off the list."
  sleep 5
done
say "- $((SECONDS - removed)) seconds after the apply, it couldn't sign in any more."

spare AWS_ACCESS_KEY_ID="$(jq -r .AccessKeyId <<<"$session")" AWS_SECRET_ACCESS_KEY="$(jq -r .SecretAccessKey <<<"$session")" \
  AWS_SESSION_TOKEN="$(jq -r .SessionToken <<<"$session")" aws lambda invoke --region "$region" --function-name "$function" --qualifier live "$folder/out.json" >/dev/null 2>&1 || true
extra=$(jq -r '.token // empty' "$folder/out.json" 2>/dev/null || true)
held=no
if [ -n "$extra" ]; then
  echo "::add-mask::$extra"
  held=yes
  curl -sS -o /dev/null -X DELETE -H "Authorization: Bearer $extra" https://api.github.com/installation/token
fi
say "- With the 15-minute sign-in it already had, it could still get a token: $held."
[ "$(github GET "/orgs/jumpstartsf/actions/runners?per_page=1")" = 200 ] && works=yes || works=no
say "- The token it already had still worked: $works."
github DELETE /installation/token >/dev/null
say "- Ended that token. The tests' own machine was never touched."
