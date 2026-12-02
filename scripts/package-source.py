"""Rebuild the GitHub source ZIP from the reviewed file manifest."""
import argparse
from hashlib import sha256
from pathlib import Path, PurePosixPath
import re
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = "RELEASE-MANIFEST.sha256"


def read_source():
    files = {}
    content = (ROOT / MANIFEST).read_bytes()
    for line in content.decode("utf-8").splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  (.+)", line)
        if not match:
            raise ValueError("Invalid release manifest")
        digest, name = match.groups()
        parts = PurePosixPath(name).parts
        file = ROOT / name
        if (not parts or name != "/".join(parts) or ":" in name or "\\" in name or
            name in files or name == MANIFEST or any(p in {".", "..", ".git"} for p in parts) or
            file.resolve() != file or not file.is_relative_to(ROOT)):
            raise ValueError("Invalid source path")
        data = file.read_bytes()
        if sha256(data).hexdigest() != digest:
            raise ValueError(f"Reviewed source changed: {name}")
        files[name] = data
    if not files:
        raise ValueError("Empty release manifest")
    files[MANIFEST] = content
    return files


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="A new ZIP outside the source tree")
    args = parser.parse_args()
    path = args.output.resolve()
    if path.suffix.lower() != ".zip" or path.is_relative_to(ROOT):
        parser.error("choose a new .zip path outside the repository")
    sources = read_source()
    with ZipFile(path, "x") as archive:
        for name, data in sorted(sources.items()):
            info = ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)
    print(f"{len(sources)} files, SHA-256 {sha256(path.read_bytes()).hexdigest()}")
