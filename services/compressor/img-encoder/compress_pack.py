#!/usr/bin/env python3
import concurrent.futures
import json
import os
import shutil
import subprocess
import sys
import threading
import time

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"}
IGNORED_LOW = {"thumbs.db", "desktop.ini", "$recycle.bin"}

WORK_DIR = "/work"
IN_DIR = "/work/in"
OUT_DIR = "/work/out"
TMP_DIR = "/work/_tmp"
CFG_PATH = "/work/config.json"
PROG_PATH = "/work/progress.json"
RES_PATH = "/work/result.json"
OUT_TAR = "/work/out.tar"


def is_ignored(name: str) -> bool:
    if not name or name.startswith(".") or name.startswith("@"):
        return True
    return name.lower() in IGNORED_LOW


def write_json_atomic(path: str, obj: dict) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)
    os.replace(tmp, path)


def main() -> int:
    cfg = {
        "format": "webp",
        "quality": 92,
        "maxEdge": 0,
        "maxPercent": 90,
        "workers": 12,
    }
    if os.path.exists(CFG_PATH):
        with open(CFG_PATH, "r", encoding="utf-8") as f:
            cfg.update(json.load(f))

    fmt = "original" if cfg.get("format") == "original" else "webp"
    quality = max(60, min(98, int(cfg.get("quality", 92))))
    max_edge = int(cfg.get("maxEdge", 0))
    max_pct = max(30, min(100, int(cfg.get("maxPercent", 90))))
    max_workers = max(1, min(20, int(cfg.get("workers", 12))))

    os.makedirs(OUT_DIR, exist_ok=True)
    os.makedirs(TMP_DIR, exist_ok=True)

    all_files = []
    for root, dirs, files in os.walk(IN_DIR):
        dirs[:] = sorted(d for d in dirs if not is_ignored(d))
        for fname in sorted(files):
            if is_ignored(fname):
                continue
            abs_p = os.path.join(root, fname)
            rel_p = os.path.relpath(abs_p, IN_DIR).replace("\\", "/")
            all_files.append((abs_p, rel_p, fname))

    # Stem collision map for WebP conversion
    stem_counts = {}
    for _, rel_p, fname in all_files:
        ext = os.path.splitext(fname)[1].lower()
        if ext not in IMAGE_EXTS:
            continue
        rel_dir = os.path.dirname(rel_p)
        stem = os.path.splitext(fname)[0]
        key = (f"{rel_dir}/{stem}" if rel_dir else stem).lower()
        stem_counts[key] = stem_counts.get(key, 0) + 1

    total = len(all_files)
    lock = threading.Lock()
    stats = {
        "done": 0,
        "total": total,
        "origBytes": 0,
        "outBytes": 0,
        "compressedCount": 0,
        "copiedCount": 0,
        "failedImgs": 0,
        "current": "",
        "stage": "compressing",
    }
    last_emit = [0.0]

    def emit_progress(force: bool = False) -> None:
        now = time.monotonic()
        if force or (now - last_emit[0] >= 0.35):
            last_emit[0] = now
            write_json_atomic(PROG_PATH, stats)

    emit_progress(force=True)

    vips_env = os.environ.copy()
    vips_env["VIPS_CONCURRENCY"] = "1"

    def process_one(idx_item):
        idx, (abs_p, rel_p, fname) = idx_item
        fsize = os.path.getsize(abs_p)
        ext = os.path.splitext(fname)[1].lower()

        if ext not in IMAGE_EXTS:
            dst = os.path.join(OUT_DIR, rel_p)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(abs_p, dst)
            out_sz = os.path.getsize(dst)
            with lock:
                stats["origBytes"] += fsize
                stats["outBytes"] += out_sz
                stats["copiedCount"] += 1
                stats["done"] += 1
                stats["current"] = fname
                emit_progress()
            return

        rel_dir = os.path.dirname(rel_p)
        stem = os.path.splitext(fname)[0]
        stem_key = (f"{rel_dir}/{stem}" if rel_dir else stem).lower()

        target_ext = ".webp"
        save_opts = f"Q={quality},effort=4"
        if fmt == "original":
            if ext == ".png":
                target_ext = ".png"
                save_opts = "compression=9"
            elif ext == ".webp":
                target_ext = ".webp"
                save_opts = f"Q={quality},effort=4"
            else:
                target_ext = ".jpg"
                save_opts = f"Q={quality},optimize_coding,interlace"

        has_collision = fmt == "webp" and stem_counts.get(stem_key, 0) > 1
        out_base = f"{stem}.{ext[1:]}{target_ext}" if has_collision else f"{stem}{target_ext}"
        out_rel = f"{rel_dir}/{out_base}" if rel_dir else out_base
        dst_comp = os.path.join(OUT_DIR, out_rel)
        dst_orig = os.path.join(OUT_DIR, rel_p)
        tmp_img = os.path.join(TMP_DIR, f"img_{idx}{target_ext}")

        compressed = False
        failed = False
        final_sz = fsize

        try:
            if max_edge > 0:
                cmd = ["vipsthumbnail", abs_p, "--size", f"{max_edge}x{max_edge}>", "-o", f"{tmp_img}[{save_opts}]"]
            else:
                cmd = ["vips", "autorot", abs_p, f"{tmp_img}[{save_opts}]"]
            proc = subprocess.run(cmd, env=vips_env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=180)
            if proc.returncode == 0 and os.path.exists(tmp_img):
                new_sz = os.path.getsize(tmp_img)
                pct = (new_sz / fsize * 100.0) if fsize > 0 else 100.0
                if 0 < new_sz < fsize and pct <= max_pct:
                    os.makedirs(os.path.dirname(dst_comp), exist_ok=True)
                    os.replace(tmp_img, dst_comp)
                    final_sz = new_sz
                    compressed = True
                else:
                    try:
                        os.remove(tmp_img)
                    except OSError:
                        pass
            else:
                failed = True
                try:
                    os.remove(tmp_img)
                except OSError:
                    pass
        except Exception:
            failed = True
            try:
                if os.path.exists(tmp_img):
                    os.remove(tmp_img)
            except OSError:
                pass

        if not compressed:
            os.makedirs(os.path.dirname(dst_orig), exist_ok=True)
            shutil.copy2(abs_p, dst_orig)
            final_sz = fsize

        with lock:
            stats["origBytes"] += fsize
            stats["outBytes"] += final_sz
            if compressed:
                stats["compressedCount"] += 1
            else:
                stats["copiedCount"] += 1
            if failed:
                stats["failedImgs"] += 1
            stats["done"] += 1
            stats["current"] = fname
            emit_progress()

    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
        futs = [pool.submit(process_one, item) for item in enumerate(all_files)]
        for fut in futs:
            fut.result()

    # Pack /work/out into /work/out.tar for single-stream SHA-256 verified resumable download
    stats["stage"] = "packing"
    emit_progress(force=True)
    tmp_tar = "/work/.tmp.out.tar"
    subprocess.run(["tar", "-cf", tmp_tar, "-C", OUT_DIR, "."], check=True)
    os.replace(tmp_tar, OUT_TAR)
    tar_bytes = os.path.getsize(OUT_TAR)

    # Free container scratch space immediately
    shutil.rmtree(TMP_DIR, ignore_errors=True)
    shutil.rmtree(IN_DIR, ignore_errors=True)
    shutil.rmtree(OUT_DIR, ignore_errors=True)

    orig_b = stats["origBytes"]
    out_b = stats["outBytes"]
    result = {
        "origBytes": orig_b,
        "outBytes": out_b,
        "savedBytes": max(0, orig_b - out_b),
        "pctOfOrig": round((out_b / orig_b) * 100.0, 1) if orig_b > 0 else 100.0,
        "totalFiles": total,
        "compressedCount": stats["compressedCount"],
        "copiedCount": stats["copiedCount"],
        "failedImgs": stats["failedImgs"],
        "tarBytes": tar_bytes,
    }
    stats["stage"] = "done"
    write_json_atomic(PROG_PATH, stats)
    write_json_atomic(RES_PATH, result)
    print(f"DONE total={total} orig={orig_b} out={out_b} tar={tar_bytes}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
