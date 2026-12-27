#!/usr/bin/env python3
"""Check built iOS configuration, signing entitlements and reviewed association files."""
import argparse
import json
import plistlib
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit


def load_json(file):
    def unique(entries):
        result = dict(entries)
        if len(entries) != len(result):
            raise ValueError('Duplicate fields in reviewed identity or association')
        return result

    with file.open('rb') as stream:
        body = stream.read(1_048_577)
    if len(body) > 1_048_576:
        raise ValueError('Reviewed identity or association exceeds the input limit')
    return json.loads(body, object_pairs_hook=unique)


def association(root, identity):
    aasa = load_json(root / '.well-known/apple-app-site-association')
    app_id = identity['candidateApplicationIdentifierPrefix'] + '.' + identity['bundleID']
    if aasa != {'webcredentials': {'apps': [app_id]}}:
        raise ValueError('AASA candidate identifier mismatch')
    return app_id


def flag(info, key):
    value = info.get(key)
    if value not in ('YES', 'NO'):
        raise ValueError(f'Built {key} is not a fixed YES or NO')
    return value == 'YES'


def move_relying_party(origin):
    if not isinstance(origin, str) or not re.fullmatch(r'https://[a-z0-9.-]+(?::[0-9]+)?', origin):
        raise ValueError('The move target needs a canonical HTTPS origin')
    url = urlsplit(origin)
    port = url.port
    if not url.hostname or url.hostname.endswith('.') or port in (0, 443) or (
            port is not None and not origin.endswith(f':{port}')):
        raise ValueError('The move target needs a canonical HTTPS origin')
    return url.hostname


def run_signing_tool(tool, *args, rejection):
    result = subprocess.run([tool, *args], capture_output=True, timeout=30)
    if result.returncode != 0:
        raise ValueError(rejection)
    return result.stdout


def signed_bundle_entitlements(app):
    info = plistlib.loads((app / 'Info.plist').read_bytes())
    name = info.get('CFBundleExecutable')
    if not isinstance(name, str) or name in ('', '.', '..') or Path(name).name != name:
        raise ValueError('The signed bundle executable is invalid')
    executable = app / name
    if not executable.is_file() or executable.is_symlink():
        raise ValueError('The signed bundle executable must be a regular bundle file')
    raw = run_signing_tool('/usr/bin/lipo', '-archs', str(executable),
                           rejection='The signed bundle architectures could not be read')
    architectures = raw.decode('ascii').split()
    if not 1 <= len(architectures) <= 8 or any(not re.fullmatch(r'[a-zA-Z0-9_]+', name) for name in architectures):
        raise ValueError('The signed bundle architectures are invalid')

    common = None
    for architecture in architectures:
        signed = run_signing_tool('/usr/bin/codesign', '--display', '--architecture', architecture,
                                  '--entitlements', '-', '--xml', str(app),
                                  rejection='The app signing entitlements could not be extracted')
        entitlements = plistlib.loads(signed)
        if not isinstance(entitlements, dict):
            raise ValueError('The app signing entitlements are invalid')
        canonical = plistlib.dumps(entitlements)
        if common is not None and common != canonical:
            raise ValueError('The app architectures have different signing entitlements')
        common = canonical
    return common


def verify_signed_app(app, profile=None, *, expect_leave_confirmation=False, move_profile=None):
    root = (profile or Path(__file__).resolve().parent).resolve()
    identity = load_json(root / 'identity.json')
    bundle_id, team = identity['bundleID'], identity['teamID']
    if not re.fullmatch(r'[A-Za-z0-9.-]+', bundle_id) or not re.fullmatch(r'[A-Z0-9]{10}', team):
        raise ValueError('Invalid reviewed app signing identity')
    if app.suffix != '.app' or not app.is_dir():
        raise ValueError('Expected an .app directory')
    requirement = f'anchor apple generic and identifier = "{bundle_id}" and certificate leaf[subject.OU] = "{team}"'

    # Check the same private copy for signature integrity, signing identity, entitlements and bundle configuration.
    with TemporaryDirectory(prefix='atarasy-ios-check-') as temporary:
        snapshot = Path(temporary) / 'Verified.app'
        shutil.copytree(app, snapshot, symlinks=True)
        for item in snapshot.rglob('*'):
            if item.is_symlink() and not item.resolve(strict=True).is_relative_to(snapshot.resolve()):
                raise ValueError('The app contains a link outside the verification copy')
        run_signing_tool('/usr/bin/codesign', '--verify', '--deep', '--strict', '--all-architectures', str(snapshot),
                     rejection='The app code signature did not verify')
        run_signing_tool('/usr/bin/codesign', '--verify', '--strict', '--all-architectures', '-R=' + requirement, str(snapshot),
                     rejection='The app signer does not match the reviewed Apple team and bundle identity')
        signed = signed_bundle_entitlements(snapshot)
        result = verify(snapshot, profile=root, expect_leave_confirmation=expect_leave_confirmation,
                        move_profile=move_profile, verified_entitlements=signed)
        return {**result, 'bundleSignatureAndEntitlementsMatch': True}


def verify(app, signed=None, profile=None, *, expect_leave_confirmation=False, move_profile=None,
           verified_entitlements=None):
    # One identity per directory: development/ beside this script, or production/.
    root = (profile or Path(__file__).resolve().parent).resolve()
    identity = load_json(root / 'identity.json')
    info = plistlib.loads((app / 'Info.plist').read_bytes())
    expected = {
        'AtarasyMemberEnvironment': identity['environment'],
        'AtarasyMemberOrigin': identity['origin'],
        'CFBundleIdentifier': identity['bundleID'],
    }
    for key, value in expected.items():
        if info.get(key) != value:
            raise ValueError(f'Built {key} does not match the {identity["environment"]} identity')
    leave_confirmation = flag(info, 'AtarasyLeaveConfirmation')
    if leave_confirmation != expect_leave_confirmation:
        raise ValueError('Built account-deletion confirmation differs from the reviewed setting')
    fenced_move = flag(info, 'AtarasyFencedHostMove')
    entitlement = 'com.apple.developer.associated-domains'
    domains = ['webcredentials:' + identity['rpID']]
    app_id = association(root, identity)
    target_name = info.get('AtarasyMoveTargetEnvironment', '')
    target_origin = info.get('AtarasyMoveTargetOrigin', '')
    if not isinstance(target_name, str) or not isinstance(target_origin, str):
        raise ValueError('Built move target values must be strings')
    if target_name or target_origin:
        if not fenced_move:
            raise ValueError('The move target uses the legacy protocol without a write fence')
        if not re.fullmatch(r'[A-Za-z0-9_-]+', target_name) or not target_origin or not move_profile:
            raise ValueError('The move target needs a complete reviewed profile')
        target_rp = move_relying_party(target_origin)
        if target_rp in (identity['rpID'], 'api-dev.vox.delivery'):
            raise ValueError('The move target must use a separate approved RP')
        target_root = move_profile.resolve()
        target = load_json(target_root / 'identity.json')
        if (target['environment'], target['origin'], target['rpID']) != (target_name, target_origin, target_rp):
            raise ValueError('Built move target does not match its reviewed profile')
        if association(target_root, target) != app_id or target['teamID'] != identity['teamID']:
            raise ValueError('The target association does not match the source app identity')
        domains.append('webcredentials:' + target_rp)
    elif fenced_move or move_profile:
        raise ValueError('A fenced move and its reviewed profile require a configured target')
    def check_domains(values, label):
        if not isinstance(values, list) or any(not isinstance(value, str) for value in values) or sorted(values) != sorted(domains):
            raise ValueError(f'{label} associated domain mismatch')
    [entitlements_file] = root.glob('*.entitlements')
    configured = plistlib.loads(entitlements_file.read_bytes())
    check_domains(configured.get(entitlement), 'Configured')
    if signed or verified_entitlements is not None:
        entitlements = plistlib.loads(verified_entitlements if verified_entitlements is not None else signed.read_bytes())
        for key, value in {
            'application-identifier': app_id,
            'com.apple.developer.team-identifier': identity['teamID'],
        }.items():
            if entitlements.get(key) != value:
                raise ValueError(f'Signed {key} mismatch')
        check_domains(entitlements.get(entitlement), 'Signed')
        if verified_entitlements is not None and identity['environment'] == 'production':
            if entitlements.get('aps-environment') != 'production' or entitlements.get('get-task-allow', False) is not False:
                raise ValueError('Production requires production APNs and a non-debuggable code signature')
    return {'builtConfigurationMatches': True,
            'accountDeletionConfirmation': leave_confirmation,
            'fencedHostMove': fenced_move,
            'exportedSigningEntitlementsMatch': bool(signed) or verified_entitlements is not None,
            'domainAssociationVerified': False}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', required=True, type=Path)
    signing = parser.add_mutually_exclusive_group()
    signing.add_argument('--signed-entitlements', type=Path,
                         help='Compare a detached entitlement report')
    signing.add_argument('--verify-signature', action='store_true',
                         help='Verify and extract signing entitlements from this app on macOS')
    parser.add_argument('--profile-dir', type=Path, help='identity directory, default: the one beside this script')
    parser.add_argument('--expect-leave-confirmation', action='store_true',
                        help='Expect the bundle to enable confirmed account deletion')
    parser.add_argument('--move-profile-dir', type=Path, help='reviewed target identity and AASA directory')
    args = parser.parse_args()
    try:
        options = {'profile': args.profile_dir, 'expect_leave_confirmation': args.expect_leave_confirmation,
                   'move_profile': args.move_profile_dir}
        if args.verify_signature:
            result = verify_signed_app(args.app, **options)
        else:
            result = verify(args.app, args.signed_entitlements, **options)
    except (OSError, ValueError, TypeError, KeyError, RuntimeError,
            plistlib.InvalidFileException, subprocess.TimeoutExpired) as failure:
        detail = str(failure) if type(failure) is ValueError else 'Could not read or verify a supplied file.'
        parser.exit(1, f'Configuration verification failed. {detail}\n')
    print(json.dumps(result, indent=2))
