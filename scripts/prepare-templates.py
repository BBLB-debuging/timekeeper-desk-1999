"""Prepare the operator's local recognition images from explicitly supplied files."""
import argparse
import json
import os
from pathlib import Path
import stat
import sys
import tempfile

from PIL import Image, ImageStat


ROOT = Path(__file__).resolve().parent.parent
DEST = ROOT / "office" / "dist" / "mumu-resources" / "image"
SIZE = (1280, 720)
# Width, height, default upper-left corner in a 1280 x 720 screenshot.
# None requires the operator to identify the correct region or provide the atlas.
TEMPLATES = {
    "analysis07": (82, 44, (1073, 78)),
    "analysis07-result": (293, 74, None),
    "battle-speed-double": (35, 25, None),
    "battle-speed-enemy": (73, 22, (33, 74)),
    "battle-speed-pause": (18, 28, (1235, 29)),
    "battle-speed-round": (34, 24, (33, 38)),
    "battle-speed-rules": (119, 45, (584, 207)),
    "battle-speed-single": (35, 25, None),
    "chapter-festival-wheel": (65, 64, (593, 323)),
    "chapter-library-x": (39, 40, (1129, 66)),
    "focus-collected": (35, 35, None),
    "free-counter": (115, 22, (1071, 24)),
    "free-one": (32, 22, None),
    "jukebox-home": (42, 36, (182, 50)),
    "limbo-auto-idle": (28, 27, (1096, 28)),
    "limbo-first-reward": (58, 29, (92, 417)),
    "limbo-last-reward": (57, 30, (849, 432)),
    "limbo-one-lower-marker": (47, 67, (393, 382)),
    "limbo-planet-one": (201, 34, (78, 161)),
    "limbo-planet-seven": (211, 37, (834, 175)),
    "limbo-reset-one-label": (83, 27, (698, 303)),
    "limbo-reset-one-prompt": (708, 29, (283, 302)),
    "stamina-cost": (22, 18, (890, 597)),
    "story-map-stars": (75, 30, None),
    "story-reward-book": (44, 43, (1130, 136)),
    "ticket": (34, 37, (890, 591)),
}
TEMPLATE_NAMES = tuple(f"{name}.png" for name in TEMPLATES)


def checked_path(path):
    """Refuse redirection through symlinks, junctions or other reparse points."""
    path = path.absolute()
    if ".." in path.parts:
        raise ValueError("请使用不含 .. 的路径")
    for part in (*reversed(path.parents), path):
        try:
            info = part.lstat()
        except FileNotFoundError:
            continue
        if (stat.S_ISLNK(info.st_mode) or
                getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            raise ValueError("不支持符号链接、目录联接或重解析点")
    return path


def load_image(path, formats):
    path = checked_path(path)
    if not path.is_file():
        raise ValueError(f"缺少文件 {path.name}")
    with Image.open(path, formats=formats) as source:
        if source.width * source.height > 32000000 or getattr(source, "n_frames", 1) != 1:
            raise ValueError("请选择单帧图片，最大 3200 万像素")
        return source.convert("RGB")


def frame(path, *, stars=False):
    image = load_image(path, ("PNG", "JPEG"))
    if image.width < 960 or abs(image.width / image.height - 16 / 9) > .015:
        raise ValueError("请提供至少 960 像素宽的 16:9 游戏画面，仅保留游戏内容")
    # The event map reader samples its stars on a different grid from Maa's HUD.
    if stars:
        return image.resize((1075, 605), Image.Resampling.BILINEAR)
    return image.resize(SIZE, Image.Resampling.LANCZOS)


def crop(image, x, y, w, h):
    if type(x) is not int or type(y) is not int or not (0 <= x <= image.width-w and 0 <= y <= image.height-h):
        raise ValueError("裁切位置超出图片边界")
    return image.crop((x, y, x+w, y+h))


def validate(name, image):
    if image.size != TEMPLATES[name][:2]:
        raise ValueError(f"{name} 所需尺寸为 {TEMPLATES[name][0]}×{TEMPLATES[name][1]}")
    if ImageStat.Stat(image.convert("L")).stddev[0] < 1:
        raise ValueError(f"{name} 模板内容为纯色或对比度不足")
    if name == "focus-collected":
        green = sum(count for count, color in image.convert("RGB").getcolors(35*35) if color == (0, 255, 0))
        if green == 0 or green >= 35*35-8:
            raise ValueError("focus-collected 需要可辨认的勾选笔画，以及纯绿色背景遮罩")
    if name == "story-map-stars":
        for y in (0, 15):
            for x in (0, 15, 30, 45, 60):
                if ImageStat.Stat(crop(image, x, y, 15, 15).convert("L")).stddev[0] < 1:
                    raise ValueError("星标图集内每格都需要可辨认的星标")
    return image.convert("L" if name.startswith("battle-speed-") else "RGB")


def load_set(directory):
    images, issues = {}, []
    for name in TEMPLATES:
        try:
            images[name] = validate(name, load_image(directory / (name + ".png"), ("PNG",)))
        except (OSError, ValueError) as e:
            issues.append(f"{name}: {e}")
    if issues:
        raise ValueError("\n".join(issues))
    return images


def save(images, replace):
    checked_path(DEST)
    pending = {}
    for name, image in images.items():
        target = checked_path(DEST / (name + ".png"))
        image = validate(name, image)
        if target.exists() and not replace:
            existing = validate(name, load_image(target, ("PNG",)))
            if existing.tobytes() != image.tobytes():
                raise ValueError(f"{name} 已存在，核对内容后可加 --replace")
            continue
        pending[target] = image
    DEST.mkdir(parents=True, exist_ok=True)
    for target, image in pending.items():
        with tempfile.NamedTemporaryFile(dir=DEST, delete=False) as f:
            temporary = Path(f.name)
        try:
            # Drop all original metadata (including any screenshot annotations).
            Image.frombytes(image.mode, image.size, image.tobytes()).save(temporary, "PNG")
            os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)
    print(f"已写入 {len(pending)} 张本机模板")


def star_atlas(manifest):
    config = json.loads(checked_path(manifest).read_text(encoding="utf-8-sig"))
    if not isinstance(config, list) or len(config) != 2 or not all(isinstance(row, list) and len(row) == 5 for row in config):
        raise ValueError("星标清单必须是两行，每行五格")
    atlas = Image.new("RGB", (75, 30))
    for row, entries in enumerate(config):
        for col, entry in enumerate(entries):
            if not isinstance(entry, list) or len(entry) != 3:
                raise ValueError("星标项格式为 [文件名, 中心横坐标, 中心纵坐标]")
            filename, x, y = entry
            if (not isinstance(filename, str) or not filename or any(s in filename for s in ("/", "\\", ":"))
                    or Path(filename).suffix.lower() not in (".png", ".jpg", ".jpeg")
                    or type(x) is not int or type(y) is not int):
                raise ValueError("星标图片使用同目录的 PNG/JPEG 文件名，坐标使用整数")
            tile = crop(frame(manifest.parent / filename, stars=True), x-7, y-7, 15, 15)
            atlas.paste(tile, (col*15, row*15))
    return atlas


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check", help="校验完整的本机模板集")
    importer = commands.add_parser("import", help="从自备模板目录导入整套 PNG")
    importer.add_argument("directory", type=Path)
    cutter = commands.add_parser("crop", help="从单张自备游戏截图裁切模板")
    cutter.add_argument("name", choices=sorted(TEMPLATES.keys() - {"story-map-stars"}))
    cutter.add_argument("screenshot", type=Path)
    cutter.add_argument("--at", metavar=("X", "Y"), type=int, nargs=2, help="1280×720 下的左上角坐标")
    cutter.add_argument("--mask", type=Path, help="仅 focus-collected 需要的 35×35 黑白保留区")
    stars = commands.add_parser("stars", help="从十格本机取样清单生成星标图集")
    stars.add_argument("manifest", type=Path)
    for cmd in (importer, cutter, stars):
        cmd.add_argument("--replace", action="store_true", help="替换同名本机模板")
    args = parser.parse_args()
    if args.command == "check":
        load_set(DEST)
        print(f"已核对 {len(TEMPLATES)} 张模板的名称、解码、尺寸和基本图像结构")
    elif args.command == "import":
        save(load_set(args.directory), args.replace)
    elif args.command == "stars":
        save({"story-map-stars": star_atlas(args.manifest)}, args.replace)
    else:
        w, h, loc = TEMPLATES[args.name]
        point = args.at or loc
        if point is None:
            raise ValueError("需要通过 --at X Y 指定模板的左上角，参阅 docs/templates.md")
        image = crop(frame(args.screenshot), *point, w, h)
        if args.name == "focus-collected":
            if args.mask is None:
                raise ValueError("需要用 --mask 提供 35×35 遮罩，白色保留图标，黑色忽略背景")
            mask = load_image(args.mask, ("PNG",)).convert("L")
            if mask.size != (w, h) or set(mask.getdata()) != {0, 255}:
                raise ValueError("遮罩必须为 35×35 且只含纯黑、纯白两色")
            image = Image.composite(image, Image.new("RGB", (w, h), (0,255,0)), mask)
        elif args.mask:
            raise ValueError("--mask 仅用于 focus-collected")
        save({args.name: image}, args.replace)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as exc:
        sys.exit(str(exc))
