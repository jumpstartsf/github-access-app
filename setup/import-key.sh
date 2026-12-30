#!/usr/bin/env bash
# Loads the GitHub app's private key into KMS, which then signs with it and gives it
# to nobody. Run it in AWS CloudShell, in the account and region that have the key:
#
#   1. Make a private key in the app's settings on GitHub. It downloads a .pem file.
#   2. Upload that file to CloudShell: Actions > Upload file.
#   3. bash import-key.sh <alias>      such as alias/aws-mgmt-github-access-1-kms
#
# It takes the one .pem file in the home folder, encrypts it for KMS, loads it, and
# deletes that copy. It prints the fingerprint GitHub shows for the key.
set -euo pipefail
umask 077
alias="${1:?usage: import-key.sh <alias>, such as alias/aws-mgmt-github-access-1-kms}"
fail() { echo "$1" >&2; exit 1; }

shopt -s nullglob
files=("${HOME}"/*.pem)
[ "${#files[@]}" -gt 0 ] || fail "No .pem file in ${HOME}. Upload the app's private key first: Actions > Upload file."
[ "${#files[@]}" -eq 1 ] || fail "More than one .pem file in ${HOME}. Leave only the one to load."
pem="${files[0]}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

read -r id state < <(aws kms describe-key --key-id "$alias" --query 'KeyMetadata.[KeyId,KeyState]' --output text) || fail "No $alias here. Check the account and the region, at the top right."
[ "$state" = PendingImport ] || fail "$alias already holds a key ($state). To replace it, add a name to keys in Terraform first, then load the new key there."

openssl pkcs8 -topk8 -nocrypt -outform DER -in "$pem" -out "$work/key.der" 2>/dev/null || fail "$pem isn't a private key."
aws kms get-parameters-for-import --key-id "$id" --wrapping-algorithm RSA_AES_KEY_WRAP_SHA_256 --wrapping-key-spec RSA_4096 > "$work/parameters.json"
jq -r .PublicKey "$work/parameters.json" | base64 -d > "$work/wrap.der"
jq -r .ImportToken "$work/parameters.json" | base64 -d > "$work/token"
# The key is encrypted with a one-time AES key, and that with KMS's own key.
openssl rand -out "$work/aes" 32
openssl enc -id-aes256-wrap-pad -K "$(od -An -vtx1 "$work/aes" | tr -d ' \n')" -iv A65959A6 -in "$work/key.der" -out "$work/key.wrapped"
openssl pkeyutl -encrypt -pubin -keyform DER -inkey "$work/wrap.der" -in "$work/aes" -out "$work/aes.wrapped" \
  -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256
cat "$work/aes.wrapped" "$work/key.wrapped" > "$work/material"
aws kms import-key-material --key-id "$id" --encrypted-key-material "fileb://$work/material" --import-token "fileb://$work/token" \
  --expiration-model KEY_MATERIAL_DOES_NOT_EXPIRE > /dev/null
rm -f "$pem"

echo "Loaded into $alias, and deleted $pem."
echo "Check that GitHub shows this fingerprint for the new key, in the app's settings:"
echo "  SHA256:$(aws kms get-public-key --key-id "$id" --query PublicKey --output text | base64 -d | openssl dgst -sha256 -binary | base64)"
echo "Then delete the .pem file from your computer."
