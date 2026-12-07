"""Exercise the exact released Worker source against its private R2 fallback."""

import json
import os
from pathlib import Path
import subprocess
import sys

from r2_release import ReleaseError, r2_credentials


def main():
    root = Path(__file__).resolve().parents[2]
    endpoint, access_key, secret_key = r2_credentials()
    releases = json.loads((root / "wrangler.jsonc").read_bytes())["vars"]
    if releases.get("GLOBAL_DATASET_RELEASE") != "glo30-mapterhorn-v1":
        raise ReleaseError("The Worker must use the verified global 30 m release.")
    environment = {
        "PATH": f"{Path(sys.executable).parent}{os.pathsep}{os.environ['PATH']}",
        "DATASET_SCOPE": "national",
        "ELEVATION_ORIGIN": "https://elevation.shiftbloom.studio",
        "ELEVATION_R2_ENDPOINT": endpoint,
        "ELEVATION_R2_ACCESS_KEY_ID": access_key,
        "ELEVATION_R2_SECRET_ACCESS_KEY": secret_key,
        **releases,
    }
    subprocess.run(["node", "scripts/verify-deploy.mjs", "fallback"], cwd=root, env=environment, check=True)


if __name__ == "__main__":
    try:
        main()
    except (ReleaseError, subprocess.SubprocessError) as error:
        sys.exit(f"Post-deploy GLO-30 verification failed: {error}")
