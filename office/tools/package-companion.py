"""Rebuild and verify the downloadable MuMu companion from the current dist files."""
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

dist = Path(__file__).resolve().parents[1] / "dist"
bundle = dist / "mumu-runner.zip"
files = ["mumu.html", "mumu.js", "mumu-runner.cjs", "mumu-worker.py", "mumu_daily.py",
         "mumu_login.py", "mumu_material_review.py", "mumu_battle_speed.py", "assets/style.css", "assets/stages.js", "assets/materials.js",
         "assets/material-picker.js", "assets/commission.js", "assets/mumu.css",
         "mumu-schedule.cjs", "mumu-autostart.ps1", "mumu_limbo.py", "mumu_lucid.py", "mumu_silence.py",
         "start-timekeeper.cmd", "mumu-startup.cjs", "mumu-emulator.cjs",
         "mumu-autostart-ui.js", "mumu-setup.html", "mumu-queue.cjs", "mumu-queue.js",
         "intake-site.cjs", "mumu-intake.cjs", "mumu-intake-ui.js", "mumu_story.py", "mumu_dialogue.py", "mumu_chapter.py"]
# Only include validated template names, even when the local directory contains additional images.
import runpy
import subprocess
import sys
prepare = dist.parents[1] / "scripts/prepare-templates.py"
subprocess.run([sys.executable, str(prepare), "check"], check=True)
files += ["mumu-resources/image/"+name for name in sorted(runpy.run_path(str(prepare))["TEMPLATE_NAMES"])]
with ZipFile(bundle, "w") as archive:
    for name in files:
        info = ZipInfo(name)
        info.compress_type = ZIP_DEFLATED
        archive.writestr(info, (dist / name).read_bytes())
with ZipFile(bundle) as archive:
    assert archive.testzip() is None
    assert all(archive.read(name) == (dist / name).read_bytes() for name in files)
print(f"Verified {len(files)} files in {bundle.name}")
