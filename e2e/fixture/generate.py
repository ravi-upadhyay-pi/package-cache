"""Writes random file or directory outputs so equal outputs prove a cache hit."""

import os
import pathlib
import sys

CHUNK_BYTES = 1024 * 1024


def write_random_file(path: pathlib.Path, total_bytes: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as out:
        remaining = total_bytes
        while remaining > 0:
            chunk = min(remaining, CHUNK_BYTES)
            out.write(os.urandom(chunk))
            remaining -= chunk


def main() -> None:
    mode = sys.argv[1]
    out_path = pathlib.Path(sys.argv[2])
    if mode == "file":
        write_random_file(out_path, int(sys.argv[3]))
        return
    if mode == "dir":
        write_random_file(out_path / "top", 16)
        write_random_file(out_path / "nested" / "leaf", 16)
        return
    raise SystemExit(f"unknown mode: {mode}")


if __name__ == "__main__":
    main()
