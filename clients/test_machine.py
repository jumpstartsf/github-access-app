"""python3 clients/test_machine.py: the machine's key, and what it tells AWS's helper and curl. e2e/ signs in for real."""

import base64
import hashlib
import io
import json
import os
import shlex
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import machine  # noqa: E402

SETTINGS = "us-west-2,arn:anchor,arn:profile,arn:role,acme-manage-runners-fn"
SESSION = {"Version": 1, "AccessKeyId": "AKID", "SecretAccessKey": "SEC/RET", "SessionToken": "SES+SION=="}


class SignIn(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = os.path.join(self.tmp.name, "keys")
        self.authority = machine.new(self.folder, "desktop")
        self.programs = self.path("programs")
        os.mkdir(self.programs)
        here = mock.patch.object(machine, "HERE", self.path("nowhere"))
        path = mock.patch.dict(os.environ, {"PATH": f"{self.programs}:{os.environ['PATH']}"})
        for patch in (here, path):
            patch.start()
            self.addCleanup(patch.stop)
        self.program("aws_signing_helper", json.dumps(SESSION))
        self.answer({"token": "ghs_1", "expires_at": "2026-12-30T02:02:03Z"})

    def tearDown(self):
        self.tmp.cleanup()

    def path(self, name):
        return os.path.join(self.tmp.name, name)

    def write(self, name, data):
        with open(self.path(name), "wb") as f:
            f.write(data)
        return self.path(name)

    def program(self, name, says, code=0):
        """A stand-in that keeps what it was asked, and says this."""
        at = os.path.join(self.programs, name)
        with open(at, "w") as f:
            f.write(f'#!/bin/sh\nprintf "%s\\n" "$@" > {shlex.quote(at)}.asked\n[ -t 0 ] || cat > {shlex.quote(at)}.input\n'
                    f"printf %s {shlex.quote(says)} {'>&2' if code else ''}\nexit {code}\n")
        os.chmod(at, stat.S_IRWXU)

    def asked(self, name, what="asked"):
        with open(os.path.join(self.programs, f"{name}.{what}")) as f:
            return f.read().splitlines()

    def answer(self, body, status=200, error=""):
        self.program("curl", f"{json.dumps(body)}\n{status} {error}")

    def token(self):
        return machine.Machine(self.folder, SETTINGS).token()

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
        self.assertEqual(self.asked("aws_signing_helper"), [
            "credential-process", "--certificate", os.path.join(self.folder, "machine.crt"), "--private-key", os.path.join(self.folder, "machine.key"),
            "--region", "us-west-2", "--trust-anchor-arn", "arn:anchor", "--profile-arn", "arn:profile", "--role-arn", "arn:role", "--session-duration", "900"])
        self.assertEqual([line for line in self.asked("curl", "input") if line], [
            'url = "https://lambda.us-west-2.amazonaws.com/2015-03-31/functions/acme-manage-runners-fn/invocations?Qualifier=live"',
            'aws-sigv4 = "aws:amz:us-west-2:lambda"', 'user = "AKID:SEC/RET"', 'header = "x-amz-security-token: SES+SION=="',
            'header = "content-type: application/json"', 'data = "{}"'])

    def test_a_machine_with_an_alias_of_its_own_asks_for_a_runner(self):
        self.answer({"name": "x", "config": "SETUP"})
        desktop = machine.Machine(self.folder, SETTINGS + ":machine-desktop")
        self.assertEqual(desktop.call({"name": "x", "label": "a\\\"b"})["config"], "SETUP")
        asked = self.asked("curl", "input")
        self.assertIn('url = "https://lambda.us-west-2.amazonaws.com/2015-03-31/functions/acme-manage-runners-fn/invocations?Qualifier=machine-desktop"', asked)
        data = next(line for line in asked if line.startswith("data = "))
        self.assertEqual(json.loads(json.loads(data[len("data = "):])), {"name": "x", "label": 'a\\"b'})
        with self.assertRaisesRegex(OSError, "gave no token"):
            desktop.token()

    def test_no_other_program_sees_the_session(self):
        self.token()
        self.assertNotRegex(" ".join(self.asked("curl")), "AKID|SEC/RET|SES")

    def test_says_why_there_is_no_token(self):
        self.answer({"errorMessage": "The app isn't installed on acme."}, error="Unhandled")
        with self.assertRaisesRegex(OSError, "isn't installed on acme"):
            self.token()
        self.answer({"refused": "not now"})
        with self.assertRaisesRegex(OSError, "not now"):
            self.token()
        self.answer({"Message": "is not authorized"}, 403)
        with self.assertRaisesRegex(OSError, "403.*not authorized"):
            self.token()
        self.program("aws_signing_helper", "AccessDeniedException: Untrusted certificate", 1)
        with self.assertRaisesRegex(OSError, "Untrusted certificate"):
            self.token()

    def test_takes_only_the_helper_it_names(self):
        os.mkdir(machine.HERE)
        build = b"AWS's helper"
        asked = []

        def site(url, timeout):
            asked.append(url)
            return io.BytesIO(build)
        with mock.patch.object(machine.platform, "system", return_value="Linux"), mock.patch.object(machine.platform, "machine", return_value="aarch64"):
            with self.assertRaisesRegex(OSError, "checksum"):
                machine.helper(site)
            self.assertEqual(os.listdir(machine.HERE), [])
            with mock.patch.dict(machine.BUILDS, {("Linux", "arm64"): ("Aarch64/aws_signing_helper", hashlib.sha256(build).hexdigest())}):
                path = machine.helper(site)
        self.assertEqual((path, os.access(path, os.X_OK)), (os.path.join(machine.HERE, "aws_signing_helper"), True))
        self.assertEqual(asked[1], f"https://rolesanywhere.amazonaws.com/releases/{machine.HELPER}/Aarch64/aws_signing_helper")

    def test_says_when_the_helper_is_missing(self):
        os.remove(os.path.join(self.programs, "aws_signing_helper"))
        with self.assertRaisesRegex(OSError, "machine.py helper"):
            self.token()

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
