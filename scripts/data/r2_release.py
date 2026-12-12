"""Publish the Vienna sample or verify the Austria release in private R2."""

import argparse
import base64
from contextlib import contextmanager
from email.utils import parsedate_to_datetime
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time


REPO = Path(__file__).resolve().parents[2]
REMOTE = "elevation:elevation-at"
RELEASES = {"sample": "at1-vienna-sample-v1", "national": "at1-2025-v1"}
MANIFEST_MAX_BYTES = 1_000_000
ACCOUNT_ID = re.compile(r"[0-9a-f]{32}")
API_TOKEN = re.compile(r"[A-Za-z0-9_-]{20,200}")


class ReleaseError(Exception):
    pass


def token_retry_delay(value, attempt):
    # Retry-After accepts decimal seconds or an HTTP date. A longer server delay
    # exceeds this preflight's budget; do not make a request before it expires.
    value = (value or "").strip()
    if value.isascii() and value.isdecimal():
        digits = value.lstrip("0") or "0"
        return int(digits) if len(digits) <= 2 else None
    if value:
        try:
            until = parsedate_to_datetime(value)
            if until.tzinfo is not None:
                return max(0, until.timestamp() - time.time())
        except (ValueError, TypeError, OverflowError):
            pass
    return 10 * (attempt + 1)


@contextmanager
def token_response(path, token):
    # The origin is fixed and http.client never follows redirects.
    for attempt in range(3):
        connection = http.client.HTTPSConnection("api.cloudflare.com", timeout=20)
        try:
            connection.request("GET", path, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
            with connection.getresponse() as response:
                if response.status != 429 or attempt == 2:
                    yield response
                    return
                delay = token_retry_delay(response.getheader("Retry-After"), attempt)
                if delay is None or delay > 60:
                    raise ReleaseError("Cloudflare token verification returned HTTP 429.")
        finally:
            connection.close()
        time.sleep(delay)


def verify_token_at(path, token):
    try:
        with token_response(path, token) as response:
            if response.status in (400, 401, 403, 404):
                return None
            if response.status != 200:
                raise ReleaseError(f"Cloudflare token verification returned HTTP {response.status}.")
            data = response.read(65_537)
            if len(data) > 65_536:
                raise ReleaseError("Cloudflare token verification response is too large.")
            payload = json.loads(data)
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        raise ReleaseError("Could not read the Cloudflare token verification response.") from None

    if not isinstance(payload, dict) or payload.get("success") is not True:
        return None
    result = payload.get("result")
    if not isinstance(result, dict) or result.get("status") != "active":
        raise ReleaseError("Cloudflare did not report an active R2 API token.")
    token_id = result.get("id")
    if not isinstance(token_id, str) or not ACCOUNT_ID.fullmatch(token_id):
        raise ReleaseError("Cloudflare returned an invalid R2 API token ID.")
    return token_id


def r2_credentials():
    account_id = os.environ.get("CF_ACCOUNT_ID", "").lower()
    token = os.environ.get("R2_BUCKET_EDIT_API_KEY", "")
    if not ACCOUNT_ID.fullmatch(account_id) or not API_TOKEN.fullmatch(token):
        raise ReleaseError("Set CF_ACCOUNT_ID and R2_BUCKET_EDIT_API_KEY in the environment.")
    endpoints = tuple(
        f"https://{account_id}{jurisdiction}.r2.cloudflarestorage.com"
        for jurisdiction in ("", ".eu", ".fedramp", ".us")
    )
    endpoint = os.environ.get("R2_ENDPOINT") or endpoints[0]
    if endpoint not in endpoints:
        raise ReleaseError("R2_ENDPOINT must be a Cloudflare R2 endpoint for CF_ACCOUNT_ID.")
    token_id = verify_token_at(f"/client/v4/accounts/{account_id}/tokens/verify", token)
    if token_id is None and not token.startswith("cfat_"):
        token_id = verify_token_at("/client/v4/user/tokens/verify", token)
    if token_id is None:
        raise ReleaseError("Cloudflare could not verify the R2 API token.")
    # Cloudflare uses the verified token ID and SHA-256 token value as S3 credentials.
    return endpoint, token_id, hashlib.sha256(token.encode("ascii")).hexdigest()


def rclone_environment():
    endpoint, access_key, secret_key = r2_credentials()
    inherited = {"PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG"}
    environment = {key: value for key, value in os.environ.items() if key.upper() in inherited}
    # Give the child only the derived pair and use no persistent rclone config.
    environment.update({
        "RCLONE_CONFIG": "notfound",
        "RCLONE_CONFIG_ELEVATION_TYPE": "s3",
        "RCLONE_CONFIG_ELEVATION_PROVIDER": "Cloudflare",
        "RCLONE_CONFIG_ELEVATION_REGION": "auto",
        "RCLONE_CONFIG_ELEVATION_ENDPOINT": endpoint,
        "RCLONE_CONFIG_ELEVATION_ACCESS_KEY_ID": access_key,
        "RCLONE_CONFIG_ELEVATION_SECRET_ACCESS_KEY": secret_key,
        "RCLONE_CONFIG_ELEVATION_ENV_AUTH": "false",
        "RCLONE_CONFIG_ELEVATION_NO_CHECK_BUCKET": "true",
    })
    return environment


def validate_manifest(raw, release, scope):
    try:
        if not raw or len(raw) > MANIFEST_MAX_BYTES:
            raise ValueError
        manifest = json.loads(raw.decode("utf-8"))
        if not isinstance(manifest, dict) or (
            type(manifest.get("schema")) is not int or manifest["schema"] != 1
            or manifest.get("dataset") != "at1" or manifest.get("release") != release
            or manifest.get("scope") != scope or manifest.get("verticalDatum") != "EPSG:9274"
        ):
            raise ValueError
        minimum_x, minimum_y, width, height = (manifest[key] for key in ("minTileX", "minTileY", "width", "height"))
        if any(type(value) is not int for value in (minimum_x, minimum_y, width, height)) or (
            min(minimum_x, minimum_y) < 0 or min(width, height) < 1 or width * height > 5_000_000
        ):
            raise ValueError
        coverage = base64.b64decode(manifest["coverage"], validate=True)
        if len(coverage) != (width * height + 7) // 8 or not any(coverage):
            raise ValueError
    except (KeyError, TypeError, ValueError, RecursionError):
        raise ReleaseError(f"R2 does not contain a valid {scope} manifest for {release}.") from None


def read_manifest(rclone, environment, release):
    key = f"{REMOTE}/{release}/manifest.json"
    options = dict(env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                   stderr=subprocess.DEVNULL, timeout=120)
    stat = subprocess.run([rclone, "lsjson", "--stat", key], **options)
    try:
        metadata = json.loads(stat.stdout)
        if stat.returncode != 0 or metadata["IsDir"] is not False:
            raise ValueError
        size = metadata["Size"]
        if type(size) is not int or not 1 <= size <= MANIFEST_MAX_BYTES:
            raise ValueError
    except (KeyError, TypeError, ValueError, RecursionError):
        raise ReleaseError(f"R2 could not find a readable manifest object for {release}.") from None
    manifest = subprocess.run([rclone, "cat", "--count", str(size + 1), key], **options)
    if manifest.returncode != 0 or len(manifest.stdout) != size:
        raise ReleaseError(f"R2 could not read the manifest for {release}.")
    return manifest.stdout


def run(scope):
    release = RELEASES[scope]
    rclone = shutil.which("rclone")
    if rclone is None:
        raise ReleaseError("Install rclone and put it on PATH.")
    if scope == "sample":
        local_release = REPO / ".data" / release
        try:
            local_bytes = (local_release / "manifest.json").read_bytes()
        except FileNotFoundError:
            raise ReleaseError("Build the Vienna sample before publishing it.") from None
        validate_manifest(local_bytes, release, scope)

    environment = rclone_environment()
    if scope == "sample":
        publish = subprocess.run(
            [sys.executable, str(Path(__file__).with_name("import_at1.py")), "publish", str(local_release), "--remote", REMOTE],
            env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if publish.returncode != 0:
            raise ReleaseError("Sample publication failed. Check the local sample and the token's bucket permissions.")

    manifest = read_manifest(rclone, environment, release)
    validate_manifest(manifest, release, scope)
    if scope == "sample" and manifest != local_bytes:
        raise ReleaseError("The published sample manifest differs from the local manifest.")
    print(f"Verified R2 {scope} release {release}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scope", choices=RELEASES)
    scope = parser.parse_args().scope
    try:
        run(scope)
    except ReleaseError as error:
        parser.exit(1, f"{error}\n")
    except (OSError, subprocess.SubprocessError):
        parser.exit(1, "Could not access the local release files or complete the R2 operation.\n")


if __name__ == "__main__":
    main()
