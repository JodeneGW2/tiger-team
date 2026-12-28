"""Print the commit of the newest production deployment that succeeded.

Prints nothing and exits 0 when no such deployment is known or the lookup
fails, so the caller selects the full check. Needs GH_TOKEN and GITHUB_REPOSITORY.
"""

import json
import os
import subprocess
import sys


def api(path):
    done = subprocess.run(["gh", "api", path], stdout=subprocess.PIPE, text=True, check=True)
    return json.loads(done.stdout)


def last_success(repo):
    try:
        for deployment in api(f"repos/{repo}/deployments?environment=production&per_page=100"):
            statuses = api(f"repos/{repo}/deployments/{deployment['id']}/statuses?per_page=1")
            if statuses and statuses[0]["state"] == "success":
                return deployment["sha"]
    except (subprocess.CalledProcessError, ValueError, KeyError, TypeError) as error:
        print(f"::warning::The deployment lookup failed: {error}", file=sys.stderr)
    return None


if __name__ == "__main__":
    sha = last_success(os.environ["GITHUB_REPOSITORY"])
    if sha is None:
        print("::warning::No successful production deployment is known; the full check runs.", file=sys.stderr)
    else:
        print(sha)
