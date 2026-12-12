"""Proves the copied platform files are byte-identical to the real repo at the pinned commit.

    REAL_REPO=../repos/agentic-platform python integration/fit_check.py

Exits non-zero if any copied file drifted, or if the real repo is not at d94cc2fe.
"""
import os
import subprocess
import sys
from pathlib import Path

PINNED = "d94cc2fe58f530e47a1c51e032fa30f269690198"
DEMO = Path(__file__).resolve().parent.parent / "src" / "agentic_platform"
REAL_ROOT = Path(os.environ.get("REAL_REPO", "../repos/agentic-platform")).resolve()
REAL = REAL_ROOT / "src" / "agentic_platform"

COPIED = [
    "core/models/memory_models.py",
    "core/models/auth_models.py",
    "core/context/request_context.py",
]


def normalise(body: str) -> str:
    # Compare content, not line endings: git may check files out as CRLF on Windows.
    return body.replace("\r\n", "\n")


def strip_provenance(body: str) -> str:
    lines = normalise(body).split("\n")
    while lines and lines[0].startswith("# --- "):
        lines.pop(0)
    return "\n".join(lines)


def main() -> int:
    head = subprocess.run(["git", "-C", str(REAL_ROOT), "rev-parse", "HEAD"],
                          capture_output=True, text=True).stdout.strip()
    ok = head == PINNED
    print(f"real repo HEAD {head[:8]} {'== pinned' if ok else '!= pinned ' + PINNED[:8]}")
    for rel in COPIED:
        real = normalise((REAL / rel).read_bytes().decode("utf-8"))
        demo = strip_provenance((DEMO / rel).read_bytes().decode("utf-8"))
        same = real == demo
        print(f"{'OK  ' if same else 'DIFF'} {rel}")
        ok &= same
    print("copied files identical to sample-agentic-platform@d94cc2fe" if ok else "FIT CHECK FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
