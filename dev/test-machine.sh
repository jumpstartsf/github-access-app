#!/usr/bin/env bash
# Prints the certificate of the machine that the tests sign in as. A real machine keeps
# its key to itself. The tests run on a new machine each time, so this one's key is kept
# in the dev account, where only the deploy and the tests can read it.
set -euo pipefail

name=/github-access/aws-dev-github-access/test-machine
folder=$(mktemp -d)
trap 'rm -rf "$folder"' EXIT

if saved=$(aws ssm get-parameter --name "$name" --with-decryption --query Parameter.Value --output text 2>"$folder/error"); then
  jq -r .authority <<<"$saved"
  exit
fi
grep -q ParameterNotFound "$folder/error" || { cat "$folder/error" >&2; exit 1; }

authority=$(python3 "$(dirname "$0")/../clients/machine.py" new "$folder/machine" test | grep '^MII')
jq -n --arg authority "$authority" --rawfile key "$folder/machine/machine.key" --rawfile certificate "$folder/machine/machine.crt" \
  '{$authority, $key, $certificate}' >"$folder/value"
aws ssm put-parameter --name "$name" --type SecureString --value "file://$folder/value" >/dev/null
echo "$authority"
