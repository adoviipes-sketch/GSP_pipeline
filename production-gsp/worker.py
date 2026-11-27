"""Adapter for the local PERF-GS source tree."""
import argparse
import json
import math
import os
import shutil
import sqlite3
import sys
from pathlib import Path

from trainer.frontend.reconstruction.pipeline import classify_dataset, reconstruct
from trainer.frontend.reconstruction.tools import ReconTools

PANORAMA_SIZE = 1024
PANORAMA_HALF_FOV = math.tan(math.radians(55))


def las_seed(config, destination):
    import numpy as np

    las = config["las"]
    cloud = np.memmap(las["file"], mode="r", dtype=np.uint8,
                      offset=las["pointOffset"], shape=(int(las["count"]), las["recordSize"]))
    indices = np.linspace(0, len(cloud) - 1, min(len(cloud), 100_000), dtype=np.int64)
    xyz = cloud[indices, :12].copy().view("<i4").astype(np.float64)
    xyz = xyz * las["scale"] + las["offset"]
    transform = np.asarray(config["alignment"], dtype=np.float64)
    xyz = (xyz @ transform[:3, :3].T + transform[:3, 3]).astype(np.float32)
    if not np.isfinite(xyz).all():
        raise ValueError("Aligned LAS coordinates exceed the supported range")

    rgb_offset = {2: 20, 3: 28, 5: 28, 7: 30, 8: 30, 10: 30}.get(las["format"])
    if rgb_offset is None:
        colors = np.full(xyz.shape, 0.5, dtype=np.float32)
    else:
        colors = cloud[indices, rgb_offset:rgb_offset + 6].copy().view("<u2").astype(np.float32)
        colors /= 65535
    np.savez(destination, xyz=xyz, srgb=colors)
    print(f"[gsp] LAS seed points: {len(xyz)}", flush=True)


def prepare_images(config, target):
    target.mkdir()
    if config["mode"] != "panorama":
        if config.get("dg6p"):
            from PIL import Image
        for index, group in enumerate(config["groups"]):
            folder = target
            if config["mode"] == "uav5":
                folder = target / f"lens_{index + 1}"
                folder.mkdir()
            for sequence, file in enumerate(group["files"]):
                source = Path(file)
                destination = folder / f"{sequence:05d}_{source.name}"
                if config.get("dg6p"):
                    with Image.open(source) as image:
                        image.draft("RGB", (2048, 2048))
                        image.thumbnail((2048, 2048))
                        image.save(destination.with_suffix(".jpg"), quality=92, exif=image.info.get("exif", b""))
                    if sequence % 25 == 0:
                        print(f"[gsp] {group['name']}: {sequence + 1}/{len(group['files'])} frames", flush=True)
                else:
                    shutil.copy2(source, destination)
        return

    import cv2
    import numpy as np

    # Six rectilinear views with overlap, sampled from the spherical image.
    size = PANORAMA_SIZE
    axis = (np.arange(size, dtype=np.float32) + 0.5) * (2 / size) - 1
    x, y = np.meshgrid(axis, -axis)
    x *= PANORAMA_HALF_FOV
    y *= PANORAMA_HALF_FOV
    views = [(0, 0), (90, 0), (180, 0), (270, 0), (0, 90), (0, -90)]
    for index, file in enumerate(config["groups"][0]["files"]):
        image = cv2.imdecode(np.fromfile(file, dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError(f"Cannot decode {file}")
        height, width = image.shape[:2]
        if abs(width - 2 * height) > 2:
            raise ValueError(f"Expected a 2:1 equirectangular panorama: {file}")
        # Padding wraps longitude independently of the clamped latitude.
        image = np.concatenate([image[:, -1:], image, image[:, :1]], axis=1)
        for face, (yaw, pitch) in enumerate(views):
            yaw, pitch = np.deg2rad([yaw, pitch])
            forward = np.cos(pitch) - y * np.sin(pitch)
            vertical = np.sin(pitch) + y * np.cos(pitch)
            longitude = np.arctan2(x, forward) + yaw
            latitude = np.arctan2(vertical, np.hypot(x, forward))
            u = ((longitude / (2 * np.pi) + 0.5) % 1) * width + 0.5
            v = np.clip((0.5 - latitude / np.pi) * height - 0.5, 0, height - 1)
            view = cv2.remap(image, u.astype("float32"), v.astype("float32"), cv2.INTER_LINEAR)
            success, encoded = cv2.imencode(".jpg", view, [cv2.IMWRITE_JPEG_QUALITY, 95])
            if not success:
                raise RuntimeError("Panorama view encoding failed")
            encoded.tofile(str(target / f"{index:06d}_{face}.jpg"))
        print(f"[gsp] {index + 1}: 6 views", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("manifest", type=Path)
    args = parser.parse_args()
    config = json.loads(args.manifest.read_text(encoding="utf-8"))
    stage_file = args.manifest.parent / "stage.txt"

    def set_stage(stage):
        stage_file.write_text(stage, encoding="utf-8")

    def report(line):
        if line.startswith("[stage] "):
            stage = line.removeprefix("[stage] ")
            if stage in {"features", "matching", "mapping", "undistort"}:
                set_stage(stage)
        print(line, flush=True)

    scene = Path(config["path"])
    if config["mode"] == "colmap":
        if classify_dataset(scene) != "colmap":
            raise ValueError("COLMAP sparse/0 is missing")
    else:
        tools = ReconTools(recon_cuda=os.environ.get("GSP_COLMAP_GPU") == "1")
        if not tools.is_ready():
            raise RuntimeError("COLMAP executable unavailable. Set COLMAP_PATH or add COLMAP to PATH.")
        set_stage("prepare")
        target = args.manifest.parent / "input"
        previous = config.get("resume_from")
        if previous:
            previous = args.manifest.parent.parent / previous
            shutil.copytree(previous / "input", target)
            work = args.manifest.parent / "scene" / "_recon_work"
            work.mkdir(parents=True)
            source_db = previous / "scene" / "_recon_work" / "database.db"
            with sqlite3.connect(source_db.as_uri() + "?mode=ro", uri=True) as source, sqlite3.connect(work / "database.db") as destination:
                source.backup(destination)
            print("[gsp] Reusing prepared images and completed feature records", flush=True)
        else:
            prepare_images(config, target)
        options = ()
        matcher = "exhaustive"
        match_options = ()
        if config["mode"] == "uav5":
            options = ("--ImageReader.single_camera_per_folder", "1")
            if config.get("dg6p"):
                matcher = "spatial"
                options += ("--FeatureExtraction.num_threads", "6", "--SiftExtraction.max_num_features", "3000")
                match_options = ("--FeatureMatching.num_threads", "8", "--SpatialMatching.max_num_neighbors", "24",
                                 "--SpatialMatching.max_distance", "200")
        elif config["mode"] == "panorama":
            center = PANORAMA_SIZE / 2
            focal = center / PANORAMA_HALF_FOV
            options = ("--ImageReader.single_camera", "1", "--ImageReader.camera_model", "PINHOLE",
                       "--ImageReader.camera_params", f"{focal},{focal},{center},{center}")
        scene = reconstruct(tools, target, args.manifest.parent / "scene",
                            matcher=matcher, progress=report, feature_options=options,
                            match_options=match_options, resume_features=bool(previous))
        if scene is None:
            raise RuntimeError("COLMAP reconstruction failed")

    set_stage("training")
    from trainer.frontend.app import main as train

    sys.argv = ["perf-gs", "--scene", str(scene), "--no-viewer", "--save-ply",
                "--compute-final-metrics", "--preset", config["preset"], "--backend", config["backend"],
                "--run-name", "gsp"]
    if config.get("iterations") is not None:
        sys.argv.extend(["--iters", str(config["iterations"])])
    if config.get("alignment") is not None:
        seeds = args.manifest.parent / "las-seed.npz"
        las_seed(config, seeds)
        sys.argv.extend(["--seed-cloud", str(seeds)])
    train()


if __name__ == "__main__":
    main()
