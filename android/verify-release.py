"""Check a signed APK against reviewed, offline Valence and Digital Asset Links inputs."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit


PACKAGE = "dev.atarasy.prototype"
DEVELOPMENT_RP = "api-dev.vox.delivery"
LOGIN_RELATION = "delegate_permission/common.get_login_creds"
RESOURCES = ("production_member_origin", "move_target_origin", "move_target_name")
PROTOCOL_FLAGS = ("leave_confirmation", "fenced_host_move")


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def certificate(value):
    require(isinstance(value, str) and re.fullmatch(r"[0-9a-fA-F]{64}|(?:[0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2}", value),
            "Invalid SHA-256 certificate fingerprint.")
    return bytes.fromhex(value.replace(":", ""))


def read_json(path):
    def unique(entries):
        result = dict(entries)
        require(len(result) == len(entries), "Duplicate JSON fields in a reviewed configuration.")
        return result

    with path.open("rb") as file:
        data = file.read(1_048_577)
    require(len(data) <= 1_048_576, "A reviewed configuration exceeds the input size limit.")
    return json.loads(data.decode("utf-8"), object_pairs_hook=unique)


def run(tool, *args):
    env = {"PATH": os.defpath, "LC_ALL": "C"}
    if java_home := os.environ.get("JAVA_HOME"):
        env["JAVA_HOME"] = java_home
    result = subprocess.run([tool, *args], capture_output=True, text=True, encoding="utf-8", env=env, timeout=30)
    require(result.returncode == 0, f"{tool.name} could not verify the APK.")
    return result.stdout


def apk_settings(aapt, apk):
    manifest = run(aapt, "dump", "badging", apk)
    require(re.search(r"^package: name='dev\.atarasy\.prototype' ", manifest, re.MULTILINE) is not None,
            "The APK package is unexpected.")
    require(re.search(r"^application-debuggable\b", manifest, re.MULTILINE) is None, "The APK is debuggable.")
    tree = run(aapt, "dump", "xmltree", apk, "--file", "AndroidManifest.xml")
    debug_flags = re.findall(r"^\s*A: android:debuggable\([^)]*\)=(.+)$", tree, re.MULTILINE)
    require(not debug_flags or debug_flags == ["(type 0x12)0x0"], "The manifest does not have a fixed non-debuggable value.")

    dump = run(aapt, "dump", "resources", apk)
    result = {}
    for name in RESOURCES:
        matches = re.findall(rf"^    resource [\da-fx]+ string/atarasy_{name}\s*\n((?:^      [^\n]*\n)+)", dump, re.MULTILINE)
        require(len(matches) == 1, "An APK member-origin resource is absent or duplicated.")
        match = re.fullmatch(r'      \(\) "([^"\\\r\n]*)"\n', matches[0])
        require(match is not None, "An APK member-origin resource has an alternate or nonliteral value.")
        result[name] = match[1]
    for name in PROTOCOL_FLAGS:
        matches = re.findall(rf"^    resource [\da-fx]+ bool/atarasy_{name}\s*\n((?:^      [^\n]*\n)+)", dump, re.MULTILINE)
        require(len(matches) == 1, "An APK protocol flag is absent or duplicated.")
        flag = re.fullmatch(r"      \(\) (true|false)\n", matches[0])
        require(flag is not None, "An APK protocol flag has an alternate or nonliteral value.")
        result[name] = flag[1] == "true"
    return result


def apk_certificates(apksigner, apk):
    report = run(apksigner, "verify", "--verbose", "--print-certs", "-Werr", apk)
    matches = re.findall(r"^Signer #(\d+) certificate SHA-256 digest: ([0-9a-fA-F]{64})$", report, re.MULTILINE)
    total = re.findall(r"^Number of signers: (\d+)$", report, re.MULTILINE)
    require(total == [str(len(matches))] and matches and {int(index) for index, _ in matches} == set(range(1, len(matches) + 1)),
            "APK signing certificates could not be identified.")
    return {certificate(value) for _, value in matches}


def inspect_apk(apk, tools):
    # Use the same bytes for manifest inspection, signature verification and the evidence digest.
    with TemporaryDirectory(prefix="atarasy-apk-check-") as directory:
        snapshot = Path(directory) / "app.apk"
        shutil.copyfile(apk, snapshot)
        settings = apk_settings(tools / "aapt2", snapshot)
        signers = apk_certificates(tools / "apksigner", snapshot)
        digest = hashlib.sha256()
        with snapshot.open("rb") as file:
            for block in iter(lambda: file.read(1_048_576), b""):
                digest.update(block)
        return settings, signers, digest.hexdigest()


def relying_party(origin):
    require(isinstance(origin, str) and re.fullmatch(r"https://[a-z0-9.-]+(?::[0-9]+)?", origin),
            "A member origin must be a canonical HTTPS origin.")
    url = urlsplit(origin)
    require(url.hostname and not url.hostname.endswith(".") and url.hostname != DEVELOPMENT_RP and
            url.port not in (0, 443) and (url.port is None or origin.endswith(f":{url.port}")),
            "A member RP is the development RP or uses a noncanonical origin.")
    return url.hostname


def verify_links(path, approved):
    statements = read_json(path)
    require(isinstance(statements, list), "Digital Asset Links must contain a statement list.")
    linked = set()
    for statement in statements:
        require(isinstance(statement, dict) and "include" not in statement,
                "Digital Asset Links needs a complete offline statement list.")
        relations, target = statement.get("relation"), statement.get("target")
        require(isinstance(relations, list) and all(isinstance(relation, str) for relation in relations) and isinstance(target, dict),
                "Invalid Digital Asset Links statement.")
        if LOGIN_RELATION not in relations or target.get("namespace") != "android_app":
            continue
        values, package = target.get("sha256_cert_fingerprints"), target.get("package_name")
        require(isinstance(values, list) and values and isinstance(package, str) and package,
                "Invalid Android credential-sharing statement.")
        certificates = {certificate(value) for value in values}
        if package == PACKAGE:
            linked.update(certificates)
        else:
            require(approved.isdisjoint(certificates), "The release certificate also grants credential sharing to another package.")
    require(linked == approved, "Digital Asset Links credential-sharing certificates differ from the approved APK signers.")


def verify_scope(origin, environment, config_path, links_path, approved):
    host = relying_party(origin)
    config = read_json(config_path)
    require(isinstance(config, dict) and (config.get("environment"), config.get("origin"), config.get("rpID")) ==
            (environment, origin, host), "Valence environment, origin or RP does not match the APK.")
    android_origins = config.get("androidAppOrigins")
    expected = {"android:apk-key-hash:" + base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii") for value in approved}
    require(isinstance(android_origins, list) and len(android_origins) == len(expected) and
            all(isinstance(value, str) and value in expected for value in android_origins) and set(android_origins) == expected,
            "Valence Android app origins differ from the approved APK signers.")
    verify_links(links_path, approved)
    return host


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apk", required=True, type=Path)
    parser.add_argument("--build-tools", required=True, type=Path)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--assetlinks", required=True, type=Path)
    parser.add_argument("--certificate-sha256", required=True, action="append")
    parser.add_argument("--expect-leave-confirmation", action="store_true",
                        help="Expect the APK to enable confirmed account deletion.")
    parser.add_argument("--move-config", type=Path)
    parser.add_argument("--move-assetlinks", type=Path)
    args = parser.parse_args()

    try:
        approved = {certificate(value) for value in args.certificate_sha256}
        apk = args.apk.resolve(strict=True)
        tools = args.build_tools.resolve(strict=True)
        settings, signers, digest = inspect_apk(apk, tools)
        require(signers == approved, "The APK is signed by an unapproved certificate.")
        source = settings["production_member_origin"]
        host = verify_scope(source, "production", args.config, args.assetlinks, approved)

        require(settings["leave_confirmation"] == args.expect_leave_confirmation,
                "The APK account-deletion confirmation flag differs from the reviewed setting.")
        move, name = settings["move_target_origin"], settings["move_target_name"]
        if move or name:
            require(settings["fenced_host_move"], "The APK move target uses the legacy protocol without a write fence.")
            require(move and name and args.move_config and args.move_assetlinks,
                    "The APK move target needs reviewed Valence and Digital Asset Links inputs.")
            require(relying_party(move) != host, "The move target shares the source RP.")
            verify_scope(move, name, args.move_config, args.move_assetlinks, approved)
        else:
            require(not settings["fenced_host_move"], "The APK enables the fenced host move without a configured target.")
            require(not args.move_config and not args.move_assetlinks, "The APK has no configured move target.")

        print(f"Verified offline APK {digest}")
        print(f"Member origin {source}" + (f" | move origin {move}" if move else ""))
        print("Account deletion confirmation " + ("enabled" if settings["leave_confirmation"] else "disabled"))
        print("Fenced host move " + ("enabled" if settings["fenced_host_move"] else "disabled"))
        return 0
    except (OSError, ValueError, subprocess.TimeoutExpired) as failure:
        detail = str(failure) if type(failure) is ValueError else "Could not read or verify a supplied file."
        print(f"Release verification failed. {detail}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
