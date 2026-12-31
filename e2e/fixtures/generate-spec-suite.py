#!/usr/bin/env python3
"""Generate the deterministic spec-test fixture suite (TC-01..TC-23).

Usage:
    python3 e2e/fixtures/generate-spec-suite.py --out <dir> [--force]

Creates shoot-bursts/, shoot-nested/, shoot-nested-sibling/ and
shoot-disconnect/ plus manifest.json. Network-free; stdlib + Pillow only.
Refuses to use a non-empty --out unless --force is given.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageEnhance, ImageFont
from PIL.TiffImagePlugin import IFDRational

WIDTH = 640
HEIGHT = 480
FIXED_MTIME = 1_700_000_000
MAKE = "NIKON CORPORATION"
MODEL = "NIKON D850"

TAG_MAKE = 0x010F
TAG_MODEL = 0x0110
TAG_EXIF_IFD = 0x8769
TAG_EXPOSURE_TIME = 0x829A
TAG_FNUMBER = 0x829D
TAG_ISO = 0x8827
TAG_DATETIME_ORIGINAL = 0x9003
TAG_EXPOSURE_BIAS = 0x9204
TAG_FOCAL_LENGTH = 0x920A
TAG_SUBSEC = 0x9291

CORRUPT_BYTES = b"\xff\xd8\xff\xe0corrupt-truncated-fixture"

XMP_BYTES = (
    b'<?xml version="1.0" encoding="UTF-8"?>\n'
    b'<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="lixa-spec-fixtures">\n'
    b' <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n'
    b'  <rdf:Description rdf:about=""'
    b' xmlns:xmp="http://ns.adobe.com/xap/1.0/"'
    b' xmlns:dc="http://purl.org/dc/elements/1.1/"'
    b' xmp:Rating="4" xmp:Label="Green">\n'
    b'   <dc:subject><rdf:Bag><rdf:li>keep-me</rdf:li></rdf:Bag></dc:subject>\n'
    b'  </rdf:Description>\n'
    b' </rdf:RDF>\n'
    b'</x:xmpmeta>\n'
)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate deterministic spec-test fixtures."
    )
    parser.add_argument("--out", required=True, type=Path, help="Output directory")
    parser.add_argument(
        "--force",
        action="store_true",
        help="Replace --out if it exists and is non-empty",
    )
    return parser.parse_args(argv)


# ---------------------------------------------------------------------------
# Image helpers (all drawing is fixed geometry: no randomness, no clock)
# ---------------------------------------------------------------------------

def load_font(size: int = 40) -> ImageFont.ImageFont:
    try:
        return ImageFont.load_default(size=size)  # type: ignore[call-arg]
    except TypeError:
        return ImageFont.load_default()


def vertical_gradient(top: tuple[int, int, int], bottom: tuple[int, int, int]) -> Image.Image:
    image = Image.new("RGB", (WIDTH, HEIGHT), top)
    draw = ImageDraw.Draw(image)
    for y in range(HEIGHT):
        t = y / (HEIGHT - 1)
        color = tuple(round(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        draw.line([(0, y), (WIDTH - 1, y)], fill=color)  # type: ignore[arg-type]
    return image


def horizontal_gradient(left: tuple[int, int, int], right: tuple[int, int, int]) -> Image.Image:
    image = Image.new("RGB", (WIDTH, HEIGHT), left)
    draw = ImageDraw.Draw(image)
    for x in range(WIDTH):
        t = x / (WIDTH - 1)
        color = tuple(round(left[i] + (right[i] - left[i]) * t) for i in range(3))
        draw.line([(x, 0), (x, HEIGHT - 1)], fill=color)  # type: ignore[arg-type]
    return image


def add_label(image: Image.Image, text: str, fg=(255, 255, 255), bg=(0, 0, 0)) -> Image.Image:
    draw = ImageDraw.Draw(image)
    font = load_font(40)
    bbox = draw.textbbox((0, 0), text, font=font)
    text_w = bbox[2] - bbox[0]
    text_h = bbox[3] - bbox[1]
    x, y = 16, HEIGHT - text_h - 28
    draw.rectangle([x, y, x + text_w + 20, y + text_h + 16], fill=bg)
    draw.text((x + 10, y + 8), text, fill=fg, font=font)
    return image


# ---------------------------------------------------------------------------
# Scenes
# ---------------------------------------------------------------------------

def burst_image(index: int) -> Image.Image:
    image = Image.new("RGB", (WIDTH, HEIGHT), (255, 255, 255))
    draw = ImageDraw.Draw(image)
    if index == 1:
        colors = [
            (220, 30, 30), (255, 255, 255), (30, 80, 220), (255, 220, 0),
            (20, 20, 20), (0, 200, 200), (230, 0, 180), (255, 255, 255),
        ]
        for i, color in enumerate(colors):
            draw.rectangle([0, i * 60, WIDTH - 1, (i + 1) * 60 - 1], fill=color)
    elif index == 2:
        for i in range(8):
            color = (0, 0, 0) if i % 2 == 0 else (255, 255, 255)
            draw.rectangle([i * 80, 0, (i + 1) * 80 - 1, HEIGHT - 1], fill=color)
        for x in (40, 200, 360, 520):
            draw.ellipse([x, 150, x + 80, 230], fill=(255, 0, 0))
    elif index == 3:
        cell = 80
        for row in range(HEIGHT // cell):
            for col in range(WIDTH // cell):
                color = (0, 0, 0) if (row + col) % 2 == 0 else (255, 255, 255)
                draw.rectangle(
                    [col * cell, row * cell, (col + 1) * cell - 1, (row + 1) * cell - 1],
                    fill=color,
                )
    else:  # index == 4: diagonal stripes + circles
        for x in range(-HEIGHT, WIDTH + HEIGHT, 90):
            draw.line([(x, 0), (x - HEIGHT, HEIGHT)], fill=(0, 0, 0), width=38)
        draw.ellipse([30, 40, 150, 160], fill=(255, 0, 0))
        draw.ellipse([470, 300, 610, 440], fill=(0, 0, 255))
        draw.rectangle([250, 180, 390, 300], fill=(255, 220, 0))
    return add_label(image, f"BURST 0{index}")


def bracket_base() -> Image.Image:
    image = vertical_gradient((110, 180, 255), (220, 240, 255))
    draw = ImageDraw.Draw(image)
    draw.ellipse([480, 40, 580, 140], fill=(255, 210, 0))
    draw.ellipse([80, 70, 260, 130], fill=(255, 255, 255))
    draw.ellipse([300, 50, 430, 110], fill=(255, 255, 255))
    draw.polygon([(0, 300), (180, 180), (320, 300)], fill=(70, 90, 70))
    draw.polygon([(220, 310), (420, 190), (640, 310)], fill=(50, 70, 60))
    draw.rectangle([0, 300, WIDTH - 1, HEIGHT - 1], fill=(110, 160, 70))
    draw.polygon([(280, 300), (360, 300), (430, 479), (210, 479)], fill=(190, 160, 110))
    for cx, cy in ((90, 330), (520, 340), (460, 410)):
        draw.ellipse([cx, cy, cx + 70, cy + 70], fill=(20, 90, 20))
        draw.rectangle([cx + 30, cy + 60, cx + 42, cy + 100], fill=(100, 60, 20))
    return add_label(image, "BRACKET")


def dup_image() -> Image.Image:
    # Horizontal (asymmetric) gradient: adjacent dHash columns differ by a
    # large, consistent step, keeping the dup pair hash-stable under JPEG noise.
    image = horizontal_gradient((245, 245, 245), (10, 10, 10))
    draw = ImageDraw.Draw(image)
    draw.rectangle([40, 180, 260, 330], fill=(0, 0, 0))
    draw.rectangle([360, 80, 600, 240], fill=(255, 255, 255), outline=(0, 0, 0), width=6)
    draw.ellipse([450, 280, 590, 420], fill=(255, 0, 0))
    draw.polygon([(180, 60), (320, 60), (250, 180)], fill=(255, 220, 0))
    draw.line([(0, 420), (300, 240)], fill=(0, 0, 0), width=18)
    return add_label(image, "DUPLICATE", fg=(255, 220, 0))


def solo_image(index: int) -> Image.Image:
    if index == 1:
        image = Image.new("RGB", (WIDTH, HEIGHT), (255, 140, 0))
        draw = ImageDraw.Draw(image)
        bands = [(255, 180, 0), (255, 90, 60), (200, 40, 90), (90, 20, 120), (30, 10, 60)]
        for i, color in enumerate(bands):
            draw.rectangle([0, i * 96, WIDTH - 1, (i + 1) * 96 - 1], fill=color)
        draw.ellipse([270, 170, 370, 270], fill=(255, 255, 220))
        return add_label(image, "SOLO 01")
    if index == 2:
        image = Image.new("RGB", (WIDTH, HEIGHT), (10, 60, 20))
        draw = ImageDraw.Draw(image)
        for i in range(8):
            color = (20, 120, 40) if i % 2 == 0 else (140, 220, 120)
            draw.rectangle([i * 80, 0, (i + 1) * 80 - 1, HEIGHT - 1], fill=color)
        draw.polygon([(120, 400), (320, 120), (520, 400)], fill=(255, 255, 255))
        return add_label(image, "SOLO 02")
    image = Image.new("RGB", (WIDTH, HEIGHT), (10, 10, 50))
    draw = ImageDraw.Draw(image)
    colors = [(255, 255, 255), (255, 0, 0), (255, 220, 0), (0, 0, 0), (0, 200, 200)]
    for i, color in enumerate(colors):
        r = 220 - i * 42
        draw.ellipse([320 - r, 225 - r, 320 + r, 225 + r], fill=color)
    return add_label(image, "SOLO 03")


def xmp_image() -> Image.Image:
    image = Image.new("RGB", (WIDTH, HEIGHT), (0, 200, 200))
    draw = ImageDraw.Draw(image)
    draw.polygon([(0, 479), (639, 120), (639, 479)], fill=(220, 0, 160))
    draw.ellipse([60, 60, 200, 200], fill=(255, 255, 255))
    draw.ellipse([430, 260, 560, 390], fill=(0, 0, 0))
    draw.rectangle([240, 40, 360, 160], fill=(255, 220, 0))
    return add_label(image, "XMP TARGET")


def gradient_scene(top, bottom, label: str, accent: str) -> Image.Image:
    image = vertical_gradient(top, bottom)
    draw = ImageDraw.Draw(image)
    if accent == "circle":
        draw.ellipse([240, 120, 400, 280], fill=(255, 255, 255))
    elif accent == "rect":
        draw.rectangle([180, 140, 460, 300], fill=(255, 255, 255))
    elif accent == "triangle":
        draw.polygon([(320, 100), (480, 320), (160, 320)], fill=(255, 255, 255))
    elif accent == "stripe":
        draw.rectangle([0, 200, WIDTH - 1, 280], fill=(255, 255, 255))
    return add_label(image, label)


# ---------------------------------------------------------------------------
# EXIF
# ---------------------------------------------------------------------------

def make_spec(
    datetime_original: str,
    subsec: str = "000",
    focal: tuple[int, int] = (50, 1),
    fnumber: tuple[int, int] = (28, 10),
    exposure: tuple[int, int] = (1, 500),
    iso: int = 200,
    bias: tuple[int, int] | None = None,
) -> dict:
    return {
        "make": MAKE,
        "model": MODEL,
        "focal": focal,
        "fnumber": fnumber,
        "exposure": exposure,
        "iso": iso,
        "datetime": datetime_original,
        "subsec": subsec,
        "bias": bias,
    }


def save_jpeg(path: Path, image: Image.Image, spec: dict, quality: int = 92) -> None:
    exif = Image.Exif()
    exif[TAG_MAKE] = spec["make"]
    exif[TAG_MODEL] = spec["model"]
    ifd = exif.get_ifd(TAG_EXIF_IFD)
    ifd[TAG_DATETIME_ORIGINAL] = spec["datetime"]
    ifd[TAG_SUBSEC] = spec["subsec"]
    ifd[TAG_FOCAL_LENGTH] = IFDRational(spec["focal"][0], spec["focal"][1])
    ifd[TAG_FNUMBER] = IFDRational(spec["fnumber"][0], spec["fnumber"][1])
    ifd[TAG_EXPOSURE_TIME] = IFDRational(spec["exposure"][0], spec["exposure"][1])
    ifd[TAG_ISO] = int(spec["iso"])
    if spec["bias"] is not None:
        ifd[TAG_EXPOSURE_BIAS] = IFDRational(spec["bias"][0], spec["bias"][1])
    path.parent.mkdir(parents=True, exist_ok=True)
    image.convert("RGB").save(path, format="JPEG", quality=quality, exif=exif)


def manifest_exif(spec: dict) -> dict:
    out = {
        "Make": spec["make"],
        "Model": spec["model"],
        "FocalLength": spec["focal"][0] / spec["focal"][1],
        "FNumber": spec["fnumber"][0] / spec["fnumber"][1],
        "ExposureTime": spec["exposure"][0] / spec["exposure"][1],
        "ExposureTimeRational": f"{spec['exposure'][0]}/{spec['exposure'][1]}",
        "ISOSpeedRatings": int(spec["iso"]),
        "DateTimeOriginal": spec["datetime"],
        "SubSecTimeOriginal": spec["subsec"],
    }
    if spec["bias"] is not None:
        out["ExposureBiasValue"] = spec["bias"][0] / spec["bias"][1]
    return out


# ---------------------------------------------------------------------------
# Self-checks: dHash + EXIF round-trip
# ---------------------------------------------------------------------------

def dhash_9x8(path: Path) -> int:
    with Image.open(path) as image:
        gray = image.convert("L").resize((9, 8), Image.Resampling.LANCZOS)
        pixels = list(gray.tobytes())
    value = 0
    for row in range(8):
        for col in range(8):
            bit = 1 if pixels[row * 9 + col] > pixels[row * 9 + col + 1] else 0
            value = (value << 1) | bit
    return value


def hamming(a: int, b: int) -> int:
    return bin(a ^ b).count("1")


def verify(out: Path, jpeg_specs: dict[str, dict]) -> None:
    for rel, spec in sorted(jpeg_specs.items()):
        with Image.open(out / rel) as image:
            exif = image.getexif()
            assert exif.get(TAG_MAKE) == spec["make"], f"{rel}: Make {exif.get(TAG_MAKE)!r}"
            assert exif.get(TAG_MODEL) == spec["model"], f"{rel}: Model {exif.get(TAG_MODEL)!r}"
            ifd = exif.get_ifd(TAG_EXIF_IFD)
            assert ifd.get(TAG_DATETIME_ORIGINAL) == spec["datetime"], f"{rel}: DateTimeOriginal"
            assert ifd.get(TAG_SUBSEC) == spec["subsec"], f"{rel}: SubSecTimeOriginal"
            assert abs(float(ifd[TAG_FOCAL_LENGTH]) - spec["focal"][0] / spec["focal"][1]) < 1e-9, f"{rel}: FocalLength"
            assert abs(float(ifd[TAG_FNUMBER]) - spec["fnumber"][0] / spec["fnumber"][1]) < 1e-9, f"{rel}: FNumber"
            assert abs(float(ifd[TAG_EXPOSURE_TIME]) - spec["exposure"][0] / spec["exposure"][1]) < 1e-12, f"{rel}: ExposureTime"
            assert int(ifd[TAG_ISO]) == spec["iso"], f"{rel}: ISOSpeedRatings"
            if spec["bias"] is not None:
                assert abs(float(ifd[TAG_EXPOSURE_BIAS]) - spec["bias"][0] / spec["bias"][1]) < 1e-9, f"{rel}: ExposureBiasValue"

    dup_dist = hamming(
        dhash_9x8(out / "shoot-bursts/dup_01.jpg"),
        dhash_9x8(out / "shoot-bursts/dup_02.jpg"),
    )
    print(f"dup_01/dup_02 dHash distance: {dup_dist} (expected <= 4)")
    assert dup_dist <= 4, f"dup dHash distance {dup_dist} > 4"

    burst_paths = [out / f"shoot-bursts/burst_0{i}.jpg" for i in range(1, 5)]
    hashes = [dhash_9x8(p) for p in burst_paths]
    min_dist = min(hamming(hashes[i], hashes[j]) for i in range(4) for j in range(i + 1, 4))
    print(f"burst pairwise minimum dHash distance: {min_dist} (expected > 8)")
    assert min_dist > 8, f"burst pairwise dHash distance {min_dist} <= 8"
    print(f"EXIF round-trip verified for {len(jpeg_specs)} JPEGs")


# ---------------------------------------------------------------------------
# Generation
# ---------------------------------------------------------------------------

def generate(out: Path) -> dict[str, dict]:
    written: list[tuple[str, dict | None, str]] = []  # (rel, exif spec, kind)
    jpeg_specs: dict[str, dict] = {}

    def write_jpeg(rel: str, image: Image.Image, spec: dict, quality: int = 92) -> None:
        save_jpeg(out / rel, image, spec, quality=quality)
        written.append((rel, spec, "jpeg"))
        jpeg_specs[rel] = spec

    def write_bytes(rel: str, data: bytes, kind: str) -> None:
        path = out / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        written.append((rel, None, kind))

    bursts = "shoot-bursts"
    for i, subsec in enumerate(("000", "250", "500", "750"), start=1):
        write_jpeg(
            f"{bursts}/burst_0{i}.jpg",
            burst_image(i),
            make_spec("2026:10:14 06:15:00", subsec=subsec,
                      focal=(50, 1), fnumber=(28, 10), exposure=(1, 500), iso=200),
        )

    base = bracket_base()
    bracket_specs = [
        ("000", (-1, 1), (1, 1000), 0.55),
        ("300", (0, 1), (1, 500), 1.0),
        ("600", (1, 1), (1, 250), 1.45),
    ]
    for i, (subsec, bias, exposure, factor) in enumerate(bracket_specs, start=1):
        image = ImageEnhance.Brightness(base).enhance(factor)
        write_jpeg(
            f"{bursts}/bracket_0{i}.jpg",
            image,
            make_spec("2026:10:14 06:20:00", subsec=subsec,
                      focal=(24, 1), fnumber=(8, 1), exposure=exposure, iso=100, bias=bias),
        )

    dup_base = dup_image()
    write_jpeg(f"{bursts}/dup_01.jpg", dup_base,
               make_spec("2026:10:14 08:00:00"), quality=92)
    write_jpeg(f"{bursts}/dup_02.jpg",
               ImageEnhance.Brightness(dup_base).enhance(0.96),
               make_spec("2026:10:14 10:00:00"), quality=65)

    for i, date in enumerate(
        ("2024:01:10 09:00:00", "2025:06:15 12:30:00", "2026:10:14 14:00:00"), start=1
    ):
        write_jpeg(f"{bursts}/solo_0{i}.jpg", solo_image(i), make_spec(date))

    write_jpeg(f"{bursts}/xmp_target.jpg", xmp_image(),
               make_spec("2026:10:14 16:00:00"))
    write_bytes(f"{bursts}/xmp_target.xmp", XMP_BYTES, "xmp")
    write_bytes(f"{bursts}/corrupt_01.jpg", CORRUPT_BYTES, "corrupt_jpeg")

    nested = "shoot-nested"
    write_jpeg(f"{nested}/sub-a/a_01.jpg",
               gradient_scene((0, 60, 180), (80, 160, 255), "A 01", "circle"),
               make_spec("2026:10:14 09:00:00"))
    write_jpeg(f"{nested}/sub-a/a_02.jpg",
               gradient_scene((30, 60, 200), (140, 90, 255), "A 02", "rect"),
               make_spec("2026:10:14 11:00:00"))
    write_jpeg(f"{nested}/sub-a/shared.jpg",
               gradient_scene((0, 70, 200), (0, 180, 255), "SUB-A SHARED", "stripe"),
               make_spec("2026:10:14 13:00:00"))
    write_jpeg(f"{nested}/sub-b/shared.jpg",
               gradient_scene((255, 90, 0), (255, 190, 60), "SUB-B SHARED", "stripe"),
               make_spec("2026:10:14 15:00:00"))

    write_jpeg("shoot-nested-sibling/sib_01.jpg",
               gradient_scene((120, 40, 200), (190, 110, 255), "SIB 01", "triangle"),
               make_spec("2026:10:14 17:00:00"))

    write_jpeg("shoot-disconnect/disc_01.jpg",
               gradient_scene((0, 140, 140), (80, 220, 200), "DISC 01", "circle"),
               make_spec("2026:10:14 18:00:00"))
    write_jpeg("shoot-disconnect/disc_02.jpg",
               gradient_scene((180, 10, 40), (255, 80, 90), "DISC 02", "rect"),
               make_spec("2026:10:14 20:00:00"))

    verify(out, jpeg_specs)

    files = []
    for rel, spec, kind in sorted(written, key=lambda item: item[0]):
        data = (out / rel).read_bytes()
        entry = {
            "path": rel,
            "kind": kind,
            "size_bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
        if spec is not None:
            entry["exif"] = manifest_exif(spec)
        files.append(entry)

    per_directory: dict[str, int] = {}
    for rel, _spec, _kind in written:
        top = rel.split("/", 1)[0]
        per_directory[top] = per_directory.get(top, 0) + 1

    groups = {
        "bursts": [f"{bursts}/burst_0{i}.jpg" for i in range(1, 5)],
        "exposure_brackets": [f"{bursts}/bracket_0{i}.jpg" for i in range(1, 4)],
        "duplicates": [f"{bursts}/dup_01.jpg", f"{bursts}/dup_02.jpg"],
    }
    directories = {
        "shoot-bursts": "shoot-bursts",
        "shoot-nested": "shoot-nested",
        "shoot-nested-sibling": "shoot-nested-sibling",
        "shoot-disconnect": "shoot-disconnect",
    }
    manifest = {
        "version": 1,
        "generator": "e2e/fixtures/generate-spec-suite.py",
        "image_size": {"width": WIDTH, "height": HEIGHT, "mode": "RGB", "format": "JPEG"},
        "fixed_mtime": FIXED_MTIME,
        "counts": {
            "total_files_excluding_manifest": len(written),
            "valid_jpegs": sum(1 for _r, _s, k in written if k == "jpeg"),
            "corrupt_jpegs": sum(1 for _r, _s, k in written if k == "corrupt_jpeg"),
            "xmp_sidecars": sum(1 for _r, _s, k in written if k == "xmp"),
            "per_directory": dict(sorted(per_directory.items())),
        },
        "directories": directories,
        "files": files,
        "groups": groups,
        "expected_groupings": groups,
        "corrupt_file": f"{bursts}/corrupt_01.jpg",
        "corrupt_filename": "corrupt_01.jpg",
        "xmp_file": f"{bursts}/xmp_target.xmp",
        "xmp_filename": "xmp_target.xmp",
        "xmp_target": f"{bursts}/xmp_target.jpg",
    }
    manifest_path = out / "manifest.json"
    manifest_path.write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )

    for rel, _spec, _kind in written:
        os.utime(out / rel, (FIXED_MTIME, FIXED_MTIME))
    os.utime(manifest_path, (FIXED_MTIME, FIXED_MTIME))
    dirs = [p for p in out.rglob("*") if p.is_dir()] + [out]
    for directory in sorted(dirs, key=lambda p: len(p.parts), reverse=True):
        os.utime(directory, (FIXED_MTIME, FIXED_MTIME))
    return manifest


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    out = args.out.expanduser().resolve()
    protected = {Path("/").resolve(), Path.home().resolve(), Path.cwd().resolve()}
    if out in protected:
        print(f"error: refusing to use protected directory: {out}", file=sys.stderr)
        return 2
    if out.exists():
        if out.is_file():
            if not args.force:
                print(f"error: --out exists and is a file: {out}", file=sys.stderr)
                return 2
            out.unlink()
        elif any(out.iterdir()):
            if not args.force:
                print(
                    f"error: --out exists and is non-empty (pass --force): {out}",
                    file=sys.stderr,
                )
                return 2
            shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)
    try:
        manifest = generate(out)
    except AssertionError as exc:
        print(f"error: self-check failed: {exc}", file=sys.stderr)
        return 1
    print(
        f"Wrote {manifest['counts']['total_files_excluding_manifest']} files "
        f"({manifest['counts']['valid_jpegs']} valid JPEGs) to {out}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
