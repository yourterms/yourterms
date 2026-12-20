"""The host release ships only a Node.js whose SHA-256 is in a checksum list that a key of the
given keyring signed, as build.py's check_signed_sum checks with gpgv."""

import hashlib
import importlib.util
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("build", HERE / "build.py")
build = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(build)

NAME = "node-v1.2.3-linux-x64.tar.xz"
BYTES = b"the real node"
# Worked out apart from build.sha256, so a fault in it cannot pass for a match.
DIGEST = hashlib.sha256(BYTES).hexdigest()


@unittest.skipUnless(shutil.which("gpg") and shutil.which("gpgv"), "the host release is built where GnuPG is")
class CheckSignedSum(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = Path(tempfile.mkdtemp())
        cls.homes = {}
        for who in ("releaser", "stranger"):
            home = cls.dir / who
            home.mkdir(mode=0o700)
            cls.homes[who] = home
            cls.gpg(who, "--passphrase", "", "--quick-gen-key", f"{who} <{who}@example.invalid>", "ed25519", "sign", "never")
        # The keyring holds the releaser's key only.
        cls.keyring = cls.dir / "keyring.gpg"
        cls.keyring.write_bytes(cls.gpg("releaser", "--export"))
        cls.tarball = cls.dir / NAME
        cls.tarball.write_bytes(BYTES)

    @classmethod
    def tearDownClass(cls):
        for home in cls.homes.values():
            subprocess.run(["gpgconf", "--kill", "gpg-agent"], env={**os.environ, "GNUPGHOME": str(home)})
        shutil.rmtree(cls.dir)

    @classmethod
    def gpg(cls, who: str, *args: str, input: bytes | None = None) -> bytes:
        env = {**os.environ, "GNUPGHOME": str(cls.homes[who])}
        return subprocess.run(["gpg", "--batch", "--quiet", *args], input=input, env=env, check=True, capture_output=True).stdout

    def signed_list(self, who: str, text: str) -> Path:
        path = self.dir / f"{self.id()}.asc"
        path.write_bytes(self.gpg(who, "--clearsign", input=text.encode()))
        return path

    def sums(self, digest: str) -> str:
        return f"{'0' * 64}  node-v1.2.3-darwin-arm64.tar.gz\n{digest}  {NAME}\n"

    def test_accepts_the_sum_a_release_key_signed(self):
        build.check_signed_sum(self.tarball, self.signed_list("releaser", self.sums(DIGEST)), self.keyring)

    def test_refuses_a_file_whose_sum_differs(self):
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            build.check_signed_sum(self.tarball, self.signed_list("releaser", self.sums("1" * 64)), self.keyring)

    def test_refuses_a_list_signed_by_a_key_outside_the_keyring(self):
        with self.assertRaisesRegex(ValueError, "signature"):
            build.check_signed_sum(self.tarball, self.signed_list("stranger", self.sums(DIGEST)), self.keyring)

    def test_refuses_a_list_changed_after_signing(self):
        path = self.signed_list("releaser", self.sums("1" * 64))
        path.write_text(path.read_text().replace("1" * 64, DIGEST))
        with self.assertRaisesRegex(ValueError, "signature"):
            build.check_signed_sum(self.tarball, path, self.keyring)

    def test_ignores_a_sum_added_outside_the_signed_text(self):
        path = self.signed_list("releaser", self.sums("1" * 64))
        path.write_text(f"{path.read_text()}{DIGEST}  {NAME}\n")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            build.check_signed_sum(self.tarball, path, self.keyring)



class CheckNoBuilderPaths(unittest.TestCase):
    """A release never names the folders it was built in, which would publish who built it where."""

    def check(self, text: str) -> None:
        with tempfile.TemporaryDirectory() as bundle:
            (Path(bundle) / "state.yaml").write_text(text)
            build.check_no_builder_paths(Path(bundle), [Path("/build/work")])

    def test_refuses_a_file_naming_the_checkout(self):
        with self.assertRaisesRegex(ValueError, "state.yaml"):
            self.check("virtualStoreDir: /build/work/node_modules/.pnpm\n")

    def test_accepts_a_longer_name_that_starts_like_it(self):
        self.check('const WORKSPACE = "/build/workspace";\n')


@unittest.skipUnless(shutil.which("systemd-analyze"), "systemd reads the units where it runs")
class Units(unittest.TestCase):
    """systemd takes every setting of the host's units: one it ignores, such as a misspelt key, a
    key in the wrong section or a value it cannot parse, would leave the host without it, as a
    KillMode that systemd ignored would let a drain's stop kill the agents' running commands."""

    def test_systemd_ignores_none_of_their_settings(self):
        units = [HERE / name for name in ("yourterms-host.service", "yourterms-host-update.service", "yourterms-host-update.timer")]
        result = subprocess.run(["systemd-analyze", "verify", "--man=no", *map(str, units)], capture_output=True, text=True)
        # It names each setting it ignores by its file and line; the missing /opt/yourterms
        # programs and the machine's own units are outside the test.
        ignored = [line for line in result.stderr.splitlines() if line.startswith(tuple(f"{unit}:" for unit in units))]
        self.assertEqual(ignored, [])


if __name__ == "__main__":
    unittest.main()
