#!/usr/bin/env python3
"""A machine outside AWS calls its function of the GitHub access app.

It signs in to AWS with a certificate (IAM Roles Anywhere), so there is no AWS key and
no GitHub key on it. The private key is made here and never leaves the machine. AWS's own
sign-in helper uses it, and curl signs the call.

  python3 machine.py new <folder> <name>          makes the key, and prints the certificate to
                                                  list in the module's functions.*.machines.
                                                  For a new key, delete the folder first
  python3 machine.py helper                       gets AWS's sign-in helper, next to this file
  python3 machine.py token <folder> <settings>    prints a token. settings is the machine's line
                                                  in the module's machines output

Needs Python's standard library, and the openssl and curl commands (curl 7.84 or newer).
"""

import base64
import hashlib
import json
import os
import platform
import secrets
import shutil
import ssl
import subprocess
import sys
import tempfile
import urllib.request

# AWS's helper: https://docs.aws.amazon.com/rolesanywhere/latest/userguide/credential-helper.html
# lists each release with these checksums.
HELPER = "1.8.7"
BUILDS = {
    ("Linux", "x86_64"): ("X86_64/Linux/Amzn2023/aws_signing_helper", "f11193c03ec71aec6f0f7523b734ba8d439f7c85dc09fa77011ea5e67ae33061"),
    ("Linux", "arm64"): ("Aarch64/Linux/Amzn2023/aws_signing_helper", "d2af61935d63be1b3d1d5cb17421b5d7e8ae4d40de01a257620846272cfb6bad"),
    ("Darwin", "x86_64"): ("X86_64/MacOS/Sonoma/aws_signing_helper", "11a23d7d9c02fbf2e01c69309778db075badb1c309838a7e07ec5d264eff2b95"),
    ("Darwin", "arm64"): ("Aarch64/MacOS/Sonoma/aws_signing_helper", "d0589f777a744c05c91668d720b8ceeded185ef29f35c97e0915d9c6163681c7"),
    ("Windows", "x86_64"): ("X86_64/Windows/Server2022/aws_signing_helper.exe", "816e50eb8c3fa6b9a2b3b20692f18754e882e7ced1db5959c69eeb03287dc68b"),
}
HERE = os.path.dirname(os.path.abspath(__file__))
KEY, CERTIFICATE, AUTHORITY = "machine.key", "machine.crt", "authority.crt"
DAYS = "3650"
CONFIG = """[req]
distinguished_name = name
[name]
[ca]
basicConstraints = critical, CA:true, pathlen:0
keyUsage = critical, keyCertSign
subjectKeyIdentifier = hash
[machine]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = clientAuth
"""


def openssl(*args, data=None):
    done = subprocess.run(["openssl", *args], input=data, capture_output=True)
    if done.returncode:
        raise OSError(f"openssl {args[0]} failed: {done.stderr.decode(errors='replace').strip()[-300:]}")
    return done.stdout


def der(certificate):
    """A certificate on one line."""
    with open(certificate) as f:
        return base64.b64encode(ssl.PEM_cert_to_DER_cert(f.read())).decode()


def new(folder, name):
    """Makes this machine's key and certificate in folder, and returns the certificate that AWS is to trust.

    AWS trusts an authority, not a certificate. So this makes an authority for this one
    machine, signs once with it, and throws its key away. Asked again, it gives the same."""
    if not name or not all(c.isascii() and (c.isalnum() or c == "-") for c in name):
        raise ValueError("a machine's name has only letters, digits and dashes")
    if os.path.exists(os.path.join(folder, KEY)):
        return der(os.path.join(folder, AUTHORITY))
    os.makedirs(folder, mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        at = lambda file: os.path.join(tmp, file)
        with open(at("conf"), "w") as f:
            f.write(CONFIG)
        for key in ("ca.key", KEY):
            openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", at(key))
        openssl("req", "-x509", "-new", "-key", at("ca.key"), "-sha256", "-days", DAYS, "-subj", f"/CN={name} authority",
                "-config", at("conf"), "-extensions", "ca", "-out", at("ca.crt"))
        openssl("req", "-new", "-key", at(KEY), "-sha256", "-subj", f"/CN={name}", "-config", at("conf"), "-out", at("csr"))
        openssl("x509", "-req", "-in", at("csr"), "-CA", at("ca.crt"), "-CAkey", at("ca.key"), "-set_serial", str(secrets.randbits(120) + 1),
                "-days", DAYS, "-sha256", "-extfile", at("conf"), "-extensions", "machine", "-out", at(CERTIFICATE))
        os.rename(at("ca.crt"), at(AUTHORITY))
        for file in (AUTHORITY, CERTIFICATE, KEY):   # the key last: once it is there, all of it is
            with open(at(file), "rb") as made:
                out = os.open(os.path.join(folder, file), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(out, "wb") as f:
                    f.write(made.read())
    return der(os.path.join(folder, AUTHORITY))


def helper_path():
    """Where the helper is for this machine: its folder, its place on AWS's site, and its checksum."""
    cpu = {"amd64": "x86_64", "aarch64": "arm64"}.get(platform.machine().lower(), platform.machine().lower())
    if (platform.system(), cpu) not in BUILDS:
        raise OSError(f"AWS has no sign-in helper for {platform.system()} on {cpu}")
    build, checksum = BUILDS[platform.system(), cpu]
    return os.path.join(HERE, build.rpartition("/")[2]), build, checksum


def helper(opener=urllib.request.urlopen):
    """Puts AWS's helper next to this file, and says where."""
    path, build, checksum = helper_path()
    with opener(f"https://rolesanywhere.amazonaws.com/releases/{HELPER}/{build}", timeout=120) as r:
        data = r.read()
    if hashlib.sha256(data).hexdigest() != checksum:
        raise OSError(f"what AWS's site gave isn't its helper {HELPER}: the checksum is another one")
    with open(path + ".new", "wb") as f:
        f.write(data)
    os.chmod(path + ".new", 0o755)
    os.replace(path + ".new", path)
    return path


def run(what, command, asks=""):
    done = subprocess.run(command, input=asks, capture_output=True, text=True, timeout=90)
    if done.returncode:
        # Says which part of the setup AWS doesn't accept. It never holds a secret.
        raise OSError(f"{what} failed: {(done.stderr or done.stdout).strip()[-500:]}")
    return done.stdout


class Machine:
    """settings: region, trust anchor, profile, role and function, with a comma between them."""

    def __init__(self, folder, settings):
        try:
            self.region, self.anchor, self.profile, self.role, self.function = settings.split(",")
        except ValueError:
            raise ValueError("the machine's settings are five values with a comma between them") from None
        self.function, _, alias = self.function.partition(":")
        self.alias = alias or "live"
        self.folder = folder

    def _session(self):
        """Fifteen minutes as the machine's role, from AWS's helper."""
        key, certificate = (os.path.join(self.folder, f) for f in (KEY, CERTIFICATE))
        if not os.path.exists(key):
            raise FileNotFoundError(f"there is no {KEY} in {self.folder}: make it with new")
        path = helper_path()[0]
        if not os.path.exists(path):
            path = shutil.which("aws_signing_helper")
        if not path:
            raise FileNotFoundError("AWS's sign-in helper isn't here: get it with python3 machine.py helper")
        return json.loads(run("the sign-in to AWS", [
            path, "credential-process", "--certificate", certificate, "--private-key", key, "--region", self.region,
            "--trust-anchor-arn", self.anchor, "--profile-arn", self.profile, "--role-arn", self.role, "--session-duration", "900"]))

    def token(self):
        """The function's token, with expires_at and permissions."""
        out = self.call()
        if not out.get("token"):
            raise OSError("the GitHub access app gave no token")
        return out

    def call(self, request=None):
        """Asks the function for something, and gives its answer. add_runner takes
        {"name": ..., "label": ...} or {"remove": <id>}."""
        c = self._session()
        # curl signs the call. It reads this from its input, so no other program sees the session.
        call = f"""
url = "https://lambda.{self.region}.amazonaws.com/2015-03-31/functions/{self.function}/invocations?Qualifier={self.alias}"
aws-sigv4 = "aws:amz:{self.region}:lambda"
user = "{c['AccessKeyId']}:{c['SecretAccessKey']}"
header = "x-amz-security-token: {c['SessionToken']}"
header = "content-type: application/json"
data = {json.dumps(json.dumps(request or {}))}
"""
        said = run("the call to AWS", ["curl", "--disable", "--silent", "--show-error", "--max-time", "70",
                                       "--write-out", "\\n%{http_code} %header{x-amz-function-error}", "--config", "-"], call)
        body, _, end = said.rpartition("\n")
        status, _, failed = end.partition(" ")
        if status != "200":
            raise OSError(f"AWS answered {status}: {body[:500]}")
        out = json.loads(body or "null")
        if failed or not isinstance(out, dict) or "refused" in out:
            why = (out.get("errorMessage") or out.get("refused")) if isinstance(out, dict) else None
            raise OSError(f"the GitHub access app refused: {why or 'it gave no reason'}")
        return out


def main(args):
    if len(args) == 3 and args[0] == "new":
        print(new(args[1], args[2]))
    elif args == ["helper"]:
        print(helper())
    elif len(args) == 3 and args[0] == "token":
        print(Machine(args[1], args[2]).token()["token"])
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, subprocess.SubprocessError) as e:
        sys.exit(f"machine.py: {e}")
