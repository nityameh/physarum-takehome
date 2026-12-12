"""Throwaway local Postgres cluster for the demo (no Docker needed).

Uses the PostgreSQL binaries on PATH (initdb, pg_ctl) to run a private cluster in
./.pgdata on port 5433 with trust auth. It never touches any other Postgres server.

    python scripts/db.py up      # init (first time) + start + create database + migrate
    python scripts/db.py down    # stop
    python scripts/db.py reset   # drop + recreate the database, then migrate

Alternative: `docker compose up -d postgres` uses pgvector/pgvector:pg16, the same
image as sample-agentic-platform's docker-compose.yaml. Point DATABASE_URL at it.
"""
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PGDATA = ROOT / ".pgdata"
PORT = os.environ.get("DEMO_PG_PORT", "5433")
DB = "e5demo"
USER = "demo"


def run(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(list(args), check=check, capture_output=True, text=True)


def up() -> None:
    if not PGDATA.exists():
        run("initdb", "-D", str(PGDATA), "-U", USER, "--auth=trust", "-E", "UTF8")
        print(f"initialised cluster in {PGDATA}")
    status = run("pg_ctl", "-D", str(PGDATA), "status", check=False)
    if status.returncode != 0:
        log = ROOT / "logs" / "postgres.log"
        log.parent.mkdir(exist_ok=True)
        # Do NOT capture output here: on Windows the server inherits the pipes and
        # the capture never finishes. The server log goes to logs/postgres.log.
        subprocess.run(["pg_ctl", "-D", str(PGDATA), "-o", f"-p {PORT}", "-l", str(log), "-w", "start"],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       stdin=subprocess.DEVNULL)
        print(f"postgres started on port {PORT}")
    exists = run("psql", "-h", "localhost", "-p", PORT, "-U", USER, "-d", "postgres", "-tAc",
                 f"SELECT 1 FROM pg_database WHERE datname='{DB}'")
    if exists.stdout.strip() != "1":
        run("createdb", "-h", "localhost", "-p", PORT, "-U", USER, DB)
        print(f"created database {DB}")
    migrate()


def migrate() -> None:
    subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], cwd=ROOT, check=True)


def down() -> None:
    run("pg_ctl", "-D", str(PGDATA), "-m", "fast", "stop", check=False)
    print("postgres stopped")


def reset() -> None:
    run("dropdb", "-h", "localhost", "-p", PORT, "-U", USER, "--if-exists", DB)
    run("createdb", "-h", "localhost", "-p", PORT, "-U", USER, DB)
    migrate()
    print("database reset")


if __name__ == "__main__":
    {"up": up, "down": down, "reset": reset, "migrate": migrate}[sys.argv[1]]()
