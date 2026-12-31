"""python3 clients/test_machine.py: the machine's sign-in, with AWS played by a function that checks each signature."""

import base64
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import machine  # noqa: E402

SETTINGS = "us-west-2,arn:anchor,arn:profile,arn:role,acme-manage-runners-fn"
NOW = datetime(2026, 12, 30, 1, 2, 3, tzinfo=timezone.utc)


class Answer(io.BytesIO):
    def __init__(self, body, headers=None):
        super().__init__(json.dumps(body).encode())
        self.headers = headers or {}


class SignIn(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = os.path.join(self.tmp.name, "keys")
        self.authority = machine.new(self.folder, "desktop")
        self.asked = []
        self.answer = Answer({"token": "ghs_1", "expires_at": "2026-12-30T02:02:03Z"})

    def tearDown(self):
        self.tmp.cleanup()

    def path(self, name):
        return os.path.join(self.tmp.name, name)

    def write(self, name, data):
        with open(self.path(name), "wb") as f:
            f.write(data)
        return self.path(name)

    def aws(self, request, timeout):
        self.asked.append(request)
        if "rolesanywhere" in request.full_url:
            return Answer({"credentialSet": [{"credentials": {"accessKeyId": "AKID", "secretAccessKey": "SECRET", "sessionToken": "SESSION"}}]})
        return self.answer

    def token(self):
        return machine.Machine(self.folder, SETTINGS, self.aws).token(NOW)

    def test_the_certificate_is_one_aws_takes(self):
        ca = self.write("ca.pem", b"-----BEGIN CERTIFICATE-----\n" + base64.encodebytes(base64.b64decode(self.authority)) + b"-----END CERTIFICATE-----\n")
        leaf = os.path.join(self.folder, machine.CERTIFICATE)
        subprocess.run(["openssl", "verify", "-CAfile", ca, leaf], check=True, capture_output=True)
        text = {f: subprocess.run(["openssl", "x509", "-in", f, "-noout", "-text"], check=True, capture_output=True, text=True).stdout for f in (ca, leaf)}
        self.assertRegex(text[ca], r"CA:TRUE(?s:.)*Certificate Sign")
        self.assertRegex(text[leaf], r"CA:FALSE(?s:.)*Digital Signature")

    def test_only_this_machine_has_a_key_and_only_its_own(self):
        self.assertEqual(sorted(os.listdir(self.folder)), [machine.AUTHORITY, machine.CERTIFICATE, machine.KEY])
        self.assertEqual(os.stat(os.path.join(self.folder, machine.KEY)).st_mode & 0o777, 0o600)

    def test_asked_again_it_gives_the_same_certificate(self):
        self.assertEqual(machine.new(self.folder, "desktop"), self.authority)

    def test_signs_in_with_the_certificate_then_asks_the_function(self):
        self.assertEqual(self.token()["token"], "ghs_1")
        first, second = self.asked
        self.assertEqual(json.loads(first.data), {"durationSeconds": 900, "profileArn": "arn:profile", "roleArn": "arn:role", "trustAnchorArn": "arn:anchor"})
        h = {k.lower(): v for k, v in first.header_items()}
        algorithm, credential, names, signature = h["authorization"].replace(",", "").replace("Credential=", "").replace("SignedHeaders=", "").replace("Signature=", "").split(" ")
        serial = subprocess.run(["openssl", "x509", "-in", os.path.join(self.folder, machine.CERTIFICATE), "-noout", "-serial"], capture_output=True, text=True).stdout
        self.assertEqual([algorithm, credential, names], ["AWS4-X509-ECDSA-SHA256", f"{int(serial.strip()[7:], 16)}/20261230/us-west-2/rolesanywhere/aws4_request", "content-type;host;x-amz-date;x-amz-x509"])
        canonical = f"POST\n/sessions\n\ncontent-type:application/json\nhost:rolesanywhere.us-west-2.amazonaws.com\nx-amz-date:20261230T010203Z\nx-amz-x509:{h['x-amz-x509']}\n\n{names}\n{hashlib.sha256(first.data).hexdigest()}"
        signed = f"{algorithm}\n20261230T010203Z\n20261230/us-west-2/rolesanywhere/aws4_request\n{hashlib.sha256(canonical.encode()).hexdigest()}"
        public = subprocess.run(["openssl", "x509", "-in", os.path.join(self.folder, machine.CERTIFICATE), "-noout", "-pubkey"], capture_output=True).stdout
        subprocess.run(["openssl", "dgst", "-sha256", "-verify", self.write("public", public), "-signature", self.write("signature", bytes.fromhex(signature))],
                       input=signed.encode(), check=True, capture_output=True)
        self.assertEqual(second.full_url, "https://lambda.us-west-2.amazonaws.com/2015-03-31/functions/acme-manage-runners-fn/invocations?Qualifier=live")
        # What botocore signs for the same request, with this test's made-up AWS key.
        self.assertEqual({k.lower(): v for k, v in second.header_items()}["authorization"], (
            "AWS4-HMAC-SHA256 Credential=AKID/20261230/us-west-2/lambda/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, "
            "Signature=f4df38fa83d69a2b23af3b6a9ec085749b67838410edda0d69ded798368db676"))  # gitleaks:allow

    def test_says_why_there_is_no_token(self):
        self.answer = Answer({"errorMessage": "The app isn't installed on acme."}, {"X-Amz-Function-Error": "Unhandled"})
        with self.assertRaisesRegex(OSError, "isn't installed on acme"):
            self.token()

        def refuse(request, timeout):
            raise urllib.error.HTTPError(request.full_url, 403, "Forbidden", {}, io.BytesIO(b'{"message":"Untrusted certificate"}'))
        with self.assertRaisesRegex(OSError, "403.*Untrusted certificate"):
            machine.Machine(self.folder, SETTINGS, refuse).token(NOW)

    def test_refuses_what_it_cannot_use(self):
        for name in ("", "a b", "x/y", "a\nb"):
            with self.assertRaises(ValueError):
                machine.new(self.path("other"), name)
        with self.assertRaises(ValueError):
            machine.Machine(self.folder, "us-west-2,arn:anchor")
        with self.assertRaisesRegex(OSError, "make it with new"):
            machine.Machine(self.path("empty"), SETTINGS).token()


if __name__ == "__main__":
    unittest.main()
