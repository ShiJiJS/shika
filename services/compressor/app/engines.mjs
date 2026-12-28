import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";

export const SSH_EXE = "/usr/bin/ssh";
export const FFPROBE_EXE = "/usr/bin/ffprobe";
export const VIPS_EXE = "/usr/bin/vips";
export const VIPSTHUMBNAIL_EXE = "/usr/bin/vipsthumbnail";
export const REMOTE_IMAGE = "shika-encoder:v1";
export const REMOTE_IMG_IMAGE = "shika-img-encoder:v1";
export const CONTAINER_PREFIX = "shika-nas-enc-";
export const IMG_CONTAINER_PREFIX = "shika-nas-img-";

export const VIDEO_EXTS = new Set([".mp4", ".mkv", ".mov", ".avi", ".webm", ".ts", ".m4v", ".wmv", ".flv"]);
export const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"]);

export function loadRemoteNodes(filePath = process.env.NODES_FILE || "/config/nodes.json") {
  const nodes = {};
  if (!fs.existsSync(filePath)) {
    console.log(`[compressor] nodes config not found at ${filePath}; running with local_vips only`);
    return nodes;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.nodes) ? raw.nodes : Object.values(raw || {});
    for (const item of list) {
      if (!item || typeof item !== "object" || !item.id || !item.host || !item.user) continue;
      const id = String(item.id).trim();
      nodes[id] = {
        id,
        label: String(item.label || id),
        host: String(item.host).trim(),
        port: Number(item.port || 22),
        user: String(item.user).trim(),
        dockerCmd: String(item.dockerCmd || "docker").trim(),
        needsSeccompUnconfined: Boolean(item.needsSeccompUnconfined),
        hasGpu: Boolean(item.hasGpu),
        cpuRuntimeRunc: Boolean(item.cpuRuntimeRunc),
        cpus: Number(item.cpus || 16),
        memory: String(item.memory || "12g"),
        packMemory: String(item.packMemory || "12g"),
        vmafThreads: Number(item.vmafThreads || 8),
        gpuLabel: item.gpuLabel ? String(item.gpuLabel) : "GPU",
      };
    }
  } catch (err) {
    console.error(`[compressor] failed to load nodes config ${filePath}: ${err.message}`);
  }
  return nodes;
}

export const REMOTE_NODES = loadRemoteNodes();

export function isIgnoredName(name) {
  if (!name) return true;
  if (name.startsWith(".") || name.startsWith("@")) return true;
  const low = name.toLowerCase();
  return low === "thumbs.db" || low === "desktop.ini" || low === "$recycle.bin";
}

export function stripAnsi(s) {
  return String(s || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("ABORTED"));
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("ABORTED"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function sha256File(filePath, signal) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const rs = fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
    const onAbort = () => { rs.destroy(); reject(new Error("ABORTED")); };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const cleanup = () => { if (signal) signal.removeEventListener("abort", onAbort); };
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("error", (err) => { cleanup(); reject(err); });
    rs.on("end", () => { cleanup(); resolve(hash.digest("hex")); });
  });
}

export function ffprobeFile(filePath) {
  return new Promise((resolve, reject) => {
    execFile(
      FFPROBE_EXE,
      ["-v", "error", "-show_entries", "format=duration,size:stream=codec_type,codec_name,width,height,codec_tag_string", "-of", "json", filePath],
      { timeout: 30000 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || err.message));
        try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
      }
    );
  });
}

export function buildSshArgs(sshKey, node, remoteCmd) {
  return [
    "-i", sshKey,
    "-p", String(node.port),
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=no",
    "-o", "UserKnownHostsFile=/dev/null",
    "-o", "LogLevel=ERROR",
    "-o", "ConnectTimeout=8",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=4",
    `${node.user}@${node.host}`,
    remoteCmd,
  ];
}

export function sshExec(sshKey, node, remoteCmd, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    execFile(
      SSH_EXE,
      buildSshArgs(sshKey, node, remoteCmd),
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const e = new Error((stderr || err.message || "SSH error").trim());
          e.code = err.code;
          e.stdout = stdout || "";
          e.stderr = stderr || "";
          return reject(e);
        }
        resolve({ stdout: stdout || "", stderr: stderr || "" });
      }
    );
  });
}

export function sshStreamUpload(sshKey, node, remoteCmd, localFilePath, totalBytes, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(SSH_EXE, buildSshArgs(sshKey, node, remoteCmd));
    const rs = fs.createReadStream(localFilePath, { highWaterMark: 1024 * 1024 });
    let sent = 0;
    let lastEmit = 0;
    let stderr = "";
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      rs.destroy();
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error("ABORTED"));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const cleanup = () => { if (signal) signal.removeEventListener("abort", onAbort); };

    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    rs.on("data", (chunk) => {
      sent += chunk.length;
      const now = Date.now();
      if (now - lastEmit > 350) {
        lastEmit = now;
        onProgress(sent, totalBytes);
      }
    });
    rs.on("error", (err) => { cleanup(); try { child.kill("SIGKILL"); } catch {}; if (!aborted) reject(err); });
    child.stdin.on("error", () => {});
    child.on("error", (err) => { cleanup(); rs.destroy(); if (!aborted) reject(err); });
    child.on("close", (code) => {
      cleanup();
      if (aborted) return;
      if (code !== 0) return reject(new Error(`SSH 流式直推失败 (rc=${code}): ${stderr.trim().slice(-240)}`));
      onProgress(sent, totalBytes);
      resolve(sent);
    });
    rs.pipe(child.stdin);
  });
}

export function sshStreamDownload(sshKey, node, remoteCmd, localFilePath, expectedBytes, onProgress, signal, options = {}) {
  const append = Boolean(options.append);
  const startOffset = Number(options.startOffset || 0);
  const keepPartial = Boolean(options.keepPartial);
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(localFilePath), { recursive: true });
    const child = spawn(SSH_EXE, buildSshArgs(sshKey, node, remoteCmd));
    const ws = fs.createWriteStream(localFilePath, { flags: append ? "a" : "w", highWaterMark: 1024 * 1024 });
    let recvd = startOffset;
    let lastEmit = 0;
    let stderr = "";
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      ws.destroy();
      try { child.kill("SIGKILL"); } catch {}
      if (!keepPartial) { try { fs.rmSync(localFilePath, { force: true }); } catch {} }
      reject(new Error("ABORTED"));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const cleanup = () => { if (signal) signal.removeEventListener("abort", onAbort); };

    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.stdout.on("data", (chunk) => {
      recvd += chunk.length;
      const now = Date.now();
      if (now - lastEmit > 350) {
        lastEmit = now;
        onProgress(recvd, expectedBytes);
      }
    });
    ws.on("error", (err) => { cleanup(); try { child.kill("SIGKILL"); } catch {}; if (!aborted) reject(err); });
    child.on("error", (err) => { cleanup(); ws.destroy(); if (!aborted) reject(err); });
    child.stdout.pipe(ws);

    let closeCode = null;
    let wsFinished = false;
    const maybeDone = () => {
      if (aborted || closeCode === null || !wsFinished) return;
      cleanup();
      if (closeCode !== 0) {
        if (!keepPartial) { try { fs.rmSync(localFilePath, { force: true }); } catch {} }
        return reject(new Error(`SSH 流式回传失败 (rc=${closeCode}): ${stderr.trim().slice(-240)}`));
      }
      onProgress(recvd, expectedBytes);
      resolve(recvd);
    };
    ws.on("finish", () => { wsFinished = true; maybeDone(); });
    child.on("close", (code) => { closeCode = code; maybeDone(); });
  });
}

export async function destroyRemoteContainer(sshKey, node, cname) {
  try {
    await sshExec(sshKey, node, `${node.dockerCmd} rm -f ${cname} >/dev/null 2>&1 || true`, 15000);
  } catch {}
}

export function parseHumanBytes(numStr, unitStr) {
  const v = Number(numStr);
  if (!Number.isFinite(v)) return 0;
  const u = (unitStr || "").toLowerCase();
  if (u === "gib" || u === "gb") return v * 1024 * 1024 * 1024;
  if (u === "mib" || u === "mb") return v * 1024 * 1024;
  if (u === "kib" || u === "kb") return v * 1024;
  return v;
}

export function parseRemoteRunLog(logText) {
  const lines = stripAnsi(logText || "").split(/\r\n|\n|\r/).map((l) => l.trim()).filter(Boolean);
  let stage = "searching";
  let stageDetail = "容器内 VMAF 探测中...";
  let crf = null;
  let vmaf = null;
  let predictedBytes = 0;
  let encodingStarted = false;
  let logPct = null;
  let fps = null;
  let eta = null;

  for (const line of lines) {
    let m;
    if ((m = line.match(/encoding sample\s+(\d+\/\d+)\s+crf\s+([\d.]+)/i))) {
      stage = "searching";
      stageDetail = `VMAF 探测 样本 ${m[1]} · CRF ${m[2]}`;
    } else if ((m = line.match(/crf\s+([\d.]+)\s+VMAF\s+([\d.]+).*?size\s+([\d.]+)\s*(KiB|MiB|GiB|KB|MB|GB)\s*\((\d+)%\)/i))) {
      crf = m[1];
      vmaf = m[2];
      predictedBytes = parseHumanBytes(m[3], m[4]);
      stage = "searching";
      stageDetail = `探测 CRF ${m[1]} · VMAF ${m[2]} · 预估 ${m[3]} ${m[4]} (${m[5]}%)`;
    } else if ((m = line.match(/crf\s+([\d.]+)\s+VMAF\s+([\d.]+).*?\((\d+)%\)/i))) {
      crf = m[1];
      vmaf = m[2];
      stage = "searching";
      stageDetail = `探测 CRF ${m[1]} · VMAF ${m[2]} · 预估 ${m[3]}%`;
    } else if ((m = line.match(/ab_av1::command::encode\]\s*(\d+)%,\s*([\d.]+)\s*fps,\s*eta\s+(.+)$/i))) {
      encodingStarted = true;
      stage = "encoding";
      logPct = Number(m[1]);
      fps = m[2];
      eta = m[3].trim();
      stageDetail = `容器编码 ${logPct}% · ${fps} fps · ETA ${eta}${crf ? ` · CRF ${crf}` : ""}`;
    } else if (line.includes("ab_av1::command::encode") || /Encoding with crf/i.test(line)) {
      encodingStarted = true;
      stage = "encoding";
      stageDetail = `全片编码中${crf ? ` (CRF ${crf})` : ""}`;
    } else if ((m = line.match(/Encoded\s+([\d.]+)\s*(KiB|MiB|GiB)\s*\((\d+)%\)/i))) {
      encodingStarted = true;
      stage = "encoding";
      logPct = 100;
      stageDetail = `编码完成：${m[1]} ${m[2]} (${m[3]}%)`;
    }
  }
  return { stage, stageDetail, crf, vmaf, predictedBytes, encodingStarted, logPct, fps, eta, tail: lines.slice(-25).join("\n") };
}

export function buildRemoteAbAv1ShellCmd(item, node, encoder, settings, cachedSearch) {
  const useDirect = Boolean(cachedSearch && cachedSearch.crf);
  const parts = useDirect
    ? ["ab-av1", "encode", "-i", "/work/in.mp4", "--crf", String(cachedSearch.crf)]
    : ["ab-av1", "auto-encode", "-v", "-i", "/work/in.mp4"];

  if (encoder === "nvenc") {
    parts.push(
      "-e", "hevc_nvenc",
      "--preset", "p7",
      "--pix-format", "yuv420p10le",
      "--enc", "tag:v:0=hvc1",
      "--enc", "multipass=fullres",
      "--enc", "spatial-aq=1",
      "--enc", "temporal-aq=1",
      "--enc", "rc-lookahead=32",
      "--enc", "map=-0:v:1?",
      "--enc", "map=-0:v:2?",
      "--enc", "map=-0:v:3?",
      "--enc", "map=-0:d?",
      "--enc", "map=-0:t?"
    );
  } else {
    const preset = (item.duration || 0) >= 1800 ? "fast" : "medium";
    parts.push(
      "-e", "libx265",
      "--preset", preset,
      "--enc", "tag:v:0=hvc1",
      "--enc", "map=-0:v:1?",
      "--enc", "map=-0:v:2?",
      "--enc", "map=-0:v:3?",
      "--enc", "map=-0:d?",
      "--enc", "map=-0:t?"
    );
  }

  if (!useDirect) {
    parts.push(
      "--min-vmaf", String(settings.minVmaf || 94),
      "--max-encoded-percent", String(settings.maxPercent || 50),
      "--vmaf", `n_subsample=${settings.nSubsample || 4}`,
      "--vmaf", `n_threads=${node.vmafThreads || 8}`,
      "--temp-dir", "/work/_tmp"
    );
  }

  const ac = (item.audio_codec || "").toLowerCase();
  if (ac && !["aac", "mp3", "opus", "alac", "flac"].includes(ac)) {
    parts.push("--acodec", "aac");
  }

  parts.push("-o", "/work/out.mp4");
  const cmdStr = parts.join(" ");
  return `${cmdStr} > /work/run.log 2>&1; echo $? > /work/exit_code`;
}

export async function downloadRemoteOutputWithRetry(sshKey, node, cname, tmpOutPath, finalOutSize, worker, pushLog, signal, remoteFilePath = "/work/out.mp4") {
  let remoteSha = null;
  try {
    const sr = await sshExec(sshKey, node, `${node.dockerCmd} exec ${cname} sha256sum ${remoteFilePath}`, 60000);
    const m = sr.stdout.trim().match(/^([0-9a-f]{64})\s/i);
    if (m) remoteSha = m[1].toLowerCase();
  } catch {}

  const maxAttempts = 6;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw new Error("ABORTED");
    let offset = 0;
    try {
      if (fs.existsSync(tmpOutPath)) offset = fs.statSync(tmpOutPath).size;
    } catch {}
    if (offset > finalOutSize) {
      try { fs.rmSync(tmpOutPath, { force: true }); } catch {}
      offset = 0;
    }

    if (offset < finalOutSize) {
      const isResume = offset > 0;
      const remoteCmd = isResume
        ? `${node.dockerCmd} exec ${cname} tail -c +${offset + 1} ${remoteFilePath}`
        : `${node.dockerCmd} exec ${cname} cat ${remoteFilePath}`;
      if (isResume) {
        pushLog(`[${worker.nodeLabel}] 第 ${attempt} 次断点补传 ${remoteFilePath}（剩 ${((finalOutSize - offset) / 1024).toFixed(1)} KiB）`, "warn");
      }
      worker.stage = "downloading_remote";
      worker.progressPct = finalOutSize > 0 ? Math.round((offset / finalOutSize) * 100) : 0;
      worker.stageDetail = isResume
        ? `从 ${node.label} 续传成品到 NAS（第 ${attempt} 次）...`
        : `正在从 ${node.label} 直传成品到 NAS (${(finalOutSize / 1024 / 1024).toFixed(1)} MB)...`;

      try {
        await sshStreamDownload(
          sshKey,
          node,
          remoteCmd,
          tmpOutPath,
          finalOutSize,
          (recvd, total) => {
            const pct = total > 0 ? Math.round((recvd / total) * 100) : 0;
            worker.progressPct = pct;
            worker.stageDetail = `从 ${node.label} 直传回 NAS ${pct}% (${(recvd / 1024 / 1024).toFixed(0)} / ${(total / 1024 / 1024).toFixed(0)} MB)`;
          },
          signal,
          { append: isResume, startOffset: offset, keepPartial: true }
        );
      } catch (e) {
        if (e.message === "ABORTED" || signal?.aborted) throw new Error("ABORTED");
        lastErr = e;
        pushLog(`[${worker.nodeLabel}] 回传中断（第 ${attempt}/${maxAttempts} 次）：${e.message}，稍后自动续传`, "warn");
        await sleep(2500, signal);
        continue;
      }
    }

    const gotSize = fs.existsSync(tmpOutPath) ? fs.statSync(tmpOutPath).size : 0;
    if (gotSize < finalOutSize) {
      lastErr = new Error(`回传未完整: 容器 ${finalOutSize} vs NAS ${gotSize} (差 ${finalOutSize - gotSize} B)`);
      pushLog(`[${worker.nodeLabel}] ${lastErr.message}，第 ${attempt}/${maxAttempts} 次自动补传尾部`, "warn");
      await sleep(1500, signal);
      continue;
    }
    if (gotSize > finalOutSize) {
      lastErr = new Error(`回传字节超出: 容器 ${finalOutSize} vs NAS ${gotSize}`);
      try { fs.rmSync(tmpOutPath, { force: true }); } catch {}
      await sleep(1500, signal);
      continue;
    }

    worker.stage = "verifying";
    worker.stageDetail = "核对远程容器与 NAS 成品 SHA-256...";
    const localSha = await sha256File(tmpOutPath, signal);
    if (remoteSha && localSha !== remoteSha) {
      lastErr = new Error(`回传 SHA-256 不一致 (NAS ${localSha.slice(0, 12)} vs 容器 ${remoteSha.slice(0, 12)})`);
      try { fs.rmSync(tmpOutPath, { force: true }); } catch {}
      pushLog(`[${worker.nodeLabel}] ${lastErr.message}，清空重传`, "warn");
      await sleep(1500, signal);
      continue;
    }
    return { size: gotSize, sha256: localSha };
  }
  throw lastErr || new Error("回传成品多次重试仍失败");
}

// ---------- Directory Scanners ----------

export function stableId(str) {
  return crypto.createHash("sha256").update(str).digest("hex").slice(0, 32);
}

export function classifyVideoTier(size, width, mbps) {
  if (size >= 2 * 1024 ** 3 || (width >= 3000 && mbps >= 12) || mbps >= 18) return "A";
  if (size >= 200 * 1024 ** 2 || mbps >= 6) return "B";
  return "C";
}

export function collectFilesRecursive(rootDir, selectedSubpaths, filterFn) {
  const results = [];
  const walk = (absDir, relBase) => {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (isIgnoredName(e.name)) continue;
      const abs = path.join(absDir, e.name);
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      if (e.isDirectory()) {
        walk(abs, rel);
      } else if (e.isFile()) {
        if (!filterFn || filterFn(e.name, abs, rel)) {
          results.push({ abs, rel, name: e.name });
        }
      }
    }
  };

  if (Array.isArray(selectedSubpaths) && selectedSubpaths.length > 0) {
    for (const sub of selectedSubpaths) {
      if (!sub || isIgnoredName(sub) || sub.includes("..")) continue;
      const abs = path.join(rootDir, ...sub.split("/"));
      if (!fs.existsSync(abs)) continue;
      const st = fs.statSync(abs);
      if (st.isDirectory()) walk(abs, sub);
      else if (st.isFile() && (!filterFn || filterFn(path.basename(abs), abs, sub))) {
        results.push({ abs, rel: sub, name: path.basename(abs) });
      }
    }
  } else {
    walk(rootDir, "");
  }
  return results;
}

export async function scanVideoDirectory(rootDir, selectedSubpaths, onProgress) {
  const files = collectFilesRecursive(rootDir, selectedSubpaths, (name) => VIDEO_EXTS.has(path.extname(name).toLowerCase()));
  const items = [];
  let done = 0;
  for (const f of files) {
    let size = 0;
    try { size = fs.statSync(f.abs).size; } catch { continue; }
    let duration = 0, width = 0, height = 0, video_codec = "", audio_codec = "";
    try {
      const p = await ffprobeFile(f.abs);
      duration = Number(p.format?.duration || 0);
      const vs = (p.streams || []).find((s) => s.codec_type === "video");
      const as = (p.streams || []).find((s) => s.codec_type === "audio");
      if (vs) {
        width = Number(vs.width || 0);
        height = Number(vs.height || 0);
        video_codec = vs.codec_name || "";
      }
      if (as) audio_codec = as.codec_name || "";
    } catch {}
    const mbps = duration > 0 ? Number(((size * 8) / duration / 1e6).toFixed(2)) : 0;
    const parts = f.rel.split("/");
    const author = parts.length > 1 ? parts[0] : path.basename(rootDir);
    items.push({
      id: stableId(`video:${f.rel}`),
      rel_path: f.rel,
      author,
      name: f.name,
      size,
      duration: Number(duration.toFixed(2)),
      width,
      height,
      mbps,
      video_codec,
      audio_codec,
      tier: classifyVideoTier(size, width, mbps),
    });
    done++;
    if (onProgress && (done % 5 === 0 || done === files.length)) {
      onProgress(done, files.length);
    }
  }
  return items;
}

export function scanPacksDirectory(rootDir, selectedSubpaths) {
  const packs = [];
  const addPackFromDir = (absDir, relPath, displayName) => {
    let imageCount = 0, otherCount = 0, totalBytes = 0;
    let jpgCount = 0, pngCount = 0, webpCount = 0;
    const walk = (d) => {
      let ents;
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (isIgnoredName(e.name)) continue;
        const fp = path.join(d, e.name);
        if (e.isDirectory()) walk(fp);
        else if (e.isFile()) {
          let sz = 0;
          try { sz = fs.statSync(fp).size; } catch { continue; }
          totalBytes += sz;
          const ext = path.extname(e.name).toLowerCase();
          if (IMAGE_EXTS.has(ext)) {
            imageCount++;
            if (ext === ".jpg" || ext === ".jpeg") jpgCount++;
            else if (ext === ".png") pngCount++;
            else if (ext === ".webp") webpCount++;
          } else {
            otherCount++;
          }
        }
      }
    };
    walk(absDir);
    if (imageCount > 0) {
      packs.push({
        id: stableId(`pack:${relPath || "."}`),
        rel_path: relPath,
        name: displayName,
        size: totalBytes,
        image_count: imageCount,
        other_count: otherCount,
        jpg_count: jpgCount,
        png_count: pngCount,
        webp_count: webpCount,
      });
    }
  };

  if (Array.isArray(selectedSubpaths) && selectedSubpaths.length > 0) {
    for (const sub of selectedSubpaths) {
      if (!sub || isIgnoredName(sub) || sub.includes("..")) continue;
      const abs = path.join(rootDir, ...sub.split("/"));
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        addPackFromDir(abs, sub, path.posix.basename(sub));
      }
    }
  } else {
    const ents = fs.readdirSync(rootDir, { withFileTypes: true }).filter((e) => !isIgnoredName(e.name));
    const subdirs = ents.filter((e) => e.isDirectory());
    const directImgs = ents.filter((e) => e.isFile() && IMAGE_EXTS.has(path.extname(e.name).toLowerCase()));
    if (subdirs.length > 0) {
      for (const d of subdirs) {
        addPackFromDir(path.join(rootDir, d.name), d.name, d.name);
      }
    }
    if (directImgs.length > 0 && subdirs.length === 0) {
      addPackFromDir(rootDir, "", path.basename(rootDir));
    } else if (directImgs.length > 0) {
      // Also capture root-level loose images as a pack if mixed
      let totalBytes = 0, jpgCount = 0, pngCount = 0, webpCount = 0;
      for (const f of directImgs) {
        totalBytes += fs.statSync(path.join(rootDir, f.name)).size;
        const ext = path.extname(f.name).toLowerCase();
        if (ext === ".jpg" || ext === ".jpeg") jpgCount++;
        else if (ext === ".png") pngCount++;
        else if (ext === ".webp") webpCount++;
      }
      packs.push({
        id: stableId("pack:."),
        rel_path: "",
        name: `${path.basename(rootDir)} (根目录散图)`,
        size: totalBytes,
        image_count: directImgs.length,
        other_count: 0,
        jpg_count: jpgCount,
        png_count: pngCount,
        webp_count: webpCount,
        directOnly: true,
      });
    }
  }
  return packs;
}

// ---------- Local libvips Image Pack Compressor ----------

function runExecFileAbortable(bin, args, env, signal, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env });
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try { child.kill("SIGKILL"); } catch {}
        reject(new Error(`${path.basename(bin)} 执行超时`));
      }
    }, timeoutMs);
    const onAbort = () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        try { child.kill("SIGKILL"); } catch {}
        reject(new Error("ABORTED"));
      }
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      if (done) return;
      done = true;
      cleanup();
      reject(err);
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      cleanup();
      if (code !== 0) return reject(new Error(`${path.basename(bin)} 退出码 ${code}: ${stderr.trim().slice(-240)}`));
      resolve();
    });
  });
}

export function moveFileSafe(srcFile, dstFile) {
  fs.mkdirSync(path.dirname(dstFile), { recursive: true });
  if (fs.existsSync(dstFile)) fs.rmSync(dstFile, { force: true });
  try {
    fs.renameSync(srcFile, dstFile);
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
    const staging = `${dstFile}.~tmp_${crypto.randomBytes(4).toString("hex")}`;
    try {
      fs.copyFileSync(srcFile, staging);
      fs.renameSync(staging, dstFile);
    } finally {
      try { fs.rmSync(staging, { force: true }); } catch {}
      try { fs.rmSync(srcFile, { force: true }); } catch {}
    }
  }
}

function copyAtomic(srcFile, dstFile, tmpDir) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmpCopy = path.join(tmpDir, `copy_${crypto.randomBytes(6).toString("hex")}`);
  try {
    fs.copyFileSync(srcFile, tmpCopy);
    moveFileSafe(tmpCopy, dstFile);
  } finally {
    try { fs.rmSync(tmpCopy, { force: true }); } catch {}
  }
}

export async function compressSinglePack({ pack, srcRoot, outRoot, tmpDir, settings, onProgress, signal }) {
  const packSrcDir = pack.rel_path ? path.join(srcRoot, ...pack.rel_path.split("/")) : srcRoot;
  const packOutDir = pack.rel_path ? path.join(outRoot, ...pack.rel_path.split("/")) : outRoot;
  const packTmpDir = path.join(tmpDir, `pack_${pack.id.slice(0, 8)}_${crypto.randomBytes(3).toString("hex")}`);

  if (!fs.existsSync(packSrcDir)) {
    throw new Error(`源图包目录不存在: ${pack.rel_path || "."}`);
  }

  fs.mkdirSync(packTmpDir, { recursive: true });
  fs.mkdirSync(packOutDir, { recursive: true });

  // Collect all files inside this pack
  const allFiles = [];
  const walk = (d, relBase) => {
    const ents = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of ents) {
      if (isIgnoredName(e.name)) continue;
      const abs = path.join(d, e.name);
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!pack.directOnly) walk(abs, rel);
      } else if (e.isFile()) {
        allFiles.push({ abs, rel, name: e.name });
      }
    }
  };
  walk(packSrcDir, "");

  // Stem collision map per folder for WebP conversion (e.g. a.jpg + a.png in same dir)
  const folderStemCounts = new Map();
  for (const f of allFiles) {
    const ext = path.extname(f.name).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) continue;
    const p = path.posix.parse(f.rel);
    const key = path.posix.join(p.dir, p.name).toLowerCase();
    folderStemCounts.set(key, (folderStemCounts.get(key) || 0) + 1);
  }

  const format = settings.format === "original" ? "original" : "webp";
  const quality = Math.min(98, Math.max(60, Number(settings.quality || 85)));
  const maxEdge = Number(settings.maxEdge || 0);
  const maxPct = Math.min(100, Math.max(30, Number(settings.maxPercent || 90)));
  const vipsEnv = { ...process.env, VIPS_CONCURRENCY: "2" };

  let origBytes = 0;
  let outBytes = 0;
  let processed = 0;
  let compressedCount = 0;
  let copiedCount = 0;
  let failedImgs = 0;

  try {
    for (let i = 0; i < allFiles.length; i++) {
      if (signal?.aborted) throw new Error("ABORTED");
      const f = allFiles[i];
      const fSize = fs.statSync(f.abs).size;
      origBytes += fSize;
      const ext = path.extname(f.name).toLowerCase();

      if (!IMAGE_EXTS.has(ext)) {
        const dst = path.join(packOutDir, ...f.rel.split("/"));
        if (!fs.existsSync(dst)) copyAtomic(f.abs, dst, packTmpDir);
        outBytes += fs.statSync(dst).size;
        copiedCount++;
        processed++;
        onProgress(processed, allFiles.length, origBytes, outBytes, f.name);
        continue;
      }

      const p = path.posix.parse(f.rel);
      const stemKey = path.posix.join(p.dir, p.name).toLowerCase();
      let targetExt = ".webp";
      let saveOpts = `Q=${quality},effort=4`;

      if (format === "original") {
        if (ext === ".png") {
          targetExt = ".png";
          saveOpts = "compression=9";
        } else if (ext === ".webp") {
          targetExt = ".webp";
          saveOpts = `Q=${quality},effort=4`;
        } else {
          targetExt = ".jpg";
          saveOpts = `Q=${quality},optimize_coding,interlace`;
        }
      }

      const hasCollision = format === "webp" && (folderStemCounts.get(stemKey) || 0) > 1;
      const outBaseName = hasCollision ? `${p.name}.${ext.slice(1)}${targetExt}` : `${p.name}${targetExt}`;
      const outRel = p.dir ? path.posix.join(p.dir, outBaseName) : outBaseName;
      const dstCompressed = path.join(packOutDir, ...outRel.split("/"));
      const dstOrigCopy = path.join(packOutDir, ...f.rel.split("/"));

      // Resume-friendly: if already written in output dir, reuse without re-encoding
      if (fs.existsSync(dstCompressed) && fs.statSync(dstCompressed).size > 0) {
        outBytes += fs.statSync(dstCompressed).size;
        compressedCount++;
        processed++;
        onProgress(processed, allFiles.length, origBytes, outBytes, f.name);
        continue;
      }
      if (dstOrigCopy !== dstCompressed && fs.existsSync(dstOrigCopy) && fs.statSync(dstOrigCopy).size === fSize) {
        outBytes += fSize;
        copiedCount++;
        processed++;
        onProgress(processed, allFiles.length, origBytes, outBytes, f.name);
        continue;
      }

      const tmpImg = path.join(packTmpDir, `img_${i}_${crypto.randomBytes(3).toString("hex")}${targetExt}`);
      try {
        if (maxEdge > 0) {
          await runExecFileAbortable(
            VIPSTHUMBNAIL_EXE,
            [f.abs, "--size", `${maxEdge}x${maxEdge}>`, "-o", `${tmpImg}[${saveOpts}]`],
            vipsEnv,
            signal
          );
        } else {
          await runExecFileAbortable(
            VIPS_EXE,
            ["autorot", f.abs, `${tmpImg}[${saveOpts}]`],
            vipsEnv,
            signal
          );
        }

        const newSize = fs.existsSync(tmpImg) ? fs.statSync(tmpImg).size : 0;
        const pct = fSize > 0 ? (newSize / fSize) * 100 : 100;
        if (newSize > 0 && newSize < fSize && pct <= maxPct) {
          fs.mkdirSync(path.dirname(dstCompressed), { recursive: true });
          if (fs.existsSync(dstCompressed)) fs.rmSync(dstCompressed, { force: true });
          moveFileSafe(tmpImg, dstCompressed);
          outBytes += newSize;
          compressedCount++;
        } else {
          try { fs.rmSync(tmpImg, { force: true }); } catch {}
          copyAtomic(f.abs, dstOrigCopy, packTmpDir);
          outBytes += fSize;
          copiedCount++;
        }
      } catch (err) {
        if (err.message === "ABORTED" || signal?.aborted) throw new Error("ABORTED");
        try { fs.rmSync(tmpImg, { force: true }); } catch {}
        // Fallback: copy original intact so the pack is never broken
        copyAtomic(f.abs, dstOrigCopy, packTmpDir);
        outBytes += fSize;
        copiedCount++;
        failedImgs++;
      }

      processed++;
      onProgress(processed, allFiles.length, origBytes, outBytes, f.name);
    }

    return {
      origBytes,
      outBytes,
      savedBytes: Math.max(0, origBytes - outBytes),
      pctOfOrig: origBytes > 0 ? Number(((outBytes / origBytes) * 100).toFixed(1)) : 100,
      totalFiles: allFiles.length,
      compressedCount,
      copiedCount,
      failedImgs,
    };
  } finally {
    // Always wipe pack temp directory — zero residual temp files!
    try { fs.rmSync(packTmpDir, { recursive: true, force: true }); } catch {}
  }
}

// ---------- Remote Image Pack Tar Helpers ----------

export function listPackRelativeFiles(packSrcDir, directOnly = false) {
  const rels = [];
  let totalBytes = 0;
  const walk = (d, relBase) => {
    const ents = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of ents) {
      if (isIgnoredName(e.name)) continue;
      const abs = path.join(d, e.name);
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!directOnly) walk(abs, rel);
      } else if (e.isFile()) {
        rels.push(rel);
        try { totalBytes += fs.statSync(abs).size; } catch {}
      }
    }
  };
  walk(packSrcDir, "");
  return { rels, totalBytes };
}

export function sshStreamTarDirUpload(sshKey, node, remoteCmd, packSrcDir, relFiles, totalBytes, onProgress, signal) {
  return new Promise((resolve, reject) => {
    if (!relFiles.length) return reject(new Error("图包目录内没有可传输的文件"));
    const tarProc = spawn("/usr/bin/tar", ["-cf", "-", "-C", packSrcDir, "--null", "--files-from=-"]);
    const sshProc = spawn(SSH_EXE, buildSshArgs(sshKey, node, remoteCmd));

    let sent = 0;
    let lastEmit = 0;
    let tarErr = "";
    let sshErr = "";
    let settled = false;

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { tarProc.kill("SIGKILL"); } catch {}
      try { sshProc.kill("SIGKILL"); } catch {}
      reject(err);
    };

    const onAbort = () => finishErr(new Error("ABORTED"));
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    tarProc.stderr.on("data", (d) => { tarErr += d.toString("utf8"); });
    sshProc.stderr.on("data", (d) => { sshErr += d.toString("utf8"); });
    tarProc.on("error", finishErr);
    sshProc.on("error", finishErr);
    sshProc.stdin.on("error", () => {});
    tarProc.stdin.on("error", () => {});

    tarProc.stdout.on("data", (chunk) => {
      sent += chunk.length;
      const now = Date.now();
      if (now - lastEmit > 350) {
        lastEmit = now;
        onProgress(sent, totalBytes);
      }
    });
    tarProc.stdout.pipe(sshProc.stdin);
    tarProc.stdin.end(Buffer.from(relFiles.join("\0"), "utf8"));

    let tarCode = null;
    let sshCode = null;
    const maybeDone = () => {
      if (settled || tarCode === null || sshCode === null) return;
      settled = true;
      cleanup();
      if (tarCode !== 0) return reject(new Error(`打包流读取失败 (tar rc=${tarCode}): ${tarErr.trim().slice(-240)}`));
      if (sshCode !== 0) return reject(new Error(`SSH 流式直推图包失败 (rc=${sshCode}): ${sshErr.trim().slice(-240)}`));
      onProgress(totalBytes, totalBytes);
      resolve(sent);
    };
    tarProc.on("close", (code) => { tarCode = code; maybeDone(); });
    sshProc.on("close", (code) => { sshCode = code; maybeDone(); });
  });
}

export function extractTarFile(tarPath, destDir, signal) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true });
    const child = spawn("/usr/bin/tar", ["-xf", tarPath, "-C", destDir]);
    let stderr = "";
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error("ABORTED"));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const cleanup = () => { if (signal) signal.removeEventListener("abort", onAbort); };
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => { if (!done) { done = true; cleanup(); reject(err); } });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      cleanup();
      if (code !== 0) return reject(new Error(`解压回传图包失败 (tar rc=${code}): ${stderr.trim().slice(-240)}`));
      resolve();
    });
  });
}

export function moveExtractedTree(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  let moved = 0;
  const walk = (curSrc, curDst) => {
    for (const e of fs.readdirSync(curSrc, { withFileTypes: true })) {
      const s = path.join(curSrc, e.name);
      const d = path.join(curDst, e.name);
      if (e.isDirectory()) {
        fs.mkdirSync(d, { recursive: true });
        walk(s, d);
      } else if (e.isFile()) {
        moveFileSafe(s, d);
        moved++;
      }
    }
  };
  walk(srcDir, dstDir);
  return moved;
}
export function sshWriteContainerFile(sshKey, node, cname, containerPath, text, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(SSH_EXE, buildSshArgs(sshKey, node, `${node.dockerCmd} exec -i ${cname} sh -c 'cat > ${containerPath}'`));
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try { child.kill("SIGKILL"); } catch {}
        reject(new Error("写入容器文件超时"));
      }
    }, timeoutMs);
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.stdin.on("error", () => {});
    child.on("error", (err) => { if (!done) { done = true; clearTimeout(timer); reject(err); } });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`写入容器文件失败 (rc=${code}): ${stderr.trim().slice(-200)}`));
      resolve();
    });
    child.stdin.end(Buffer.from(String(text), "utf8"));
  });
}
