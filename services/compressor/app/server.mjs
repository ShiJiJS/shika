import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  REMOTE_NODES,
  REMOTE_IMAGE,
  REMOTE_IMG_IMAGE,
  CONTAINER_PREFIX,
  IMG_CONTAINER_PREFIX,
  VIDEO_EXTS,
  IMAGE_EXTS,
  isIgnoredName,
  sleep,
  ffprobeFile,
  sshExec,
  sshStreamUpload,
  destroyRemoteContainer,
  parseRemoteRunLog,
  buildRemoteAbAv1ShellCmd,
  downloadRemoteOutputWithRetry,
  scanVideoDirectory,
  scanPacksDirectory,
  compressSinglePack,
  listPackRelativeFiles,
  sshStreamTarDirUpload,
  extractTarFile,
  moveExtractedTree,
  sshWriteContainerFile,
} from "./engines.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8762);
const HOST = process.env.HOST || "0.0.0.0";
const PROTO = "http";

const DATA_DIR = process.env.DATA_DIR || "/data";
const TASKS_DIR = path.join(DATA_DIR, "tasks");
const SHIKA_AUTH_FILE = path.join(DATA_DIR, "shika-auth.json");
const NAS_RO_ROOT = process.env.NAS_RO_ROOT || "/nas";
const NAS_HOST_PREFIX = process.env.NAS_HOST_PREFIX || "/nas";
const OUT_VIDEO_ROOT = process.env.OUT_VIDEO_ROOT || "/shika_work/video-compressed";
const OUT_PACKS_ROOT = process.env.OUT_PACKS_ROOT || "/shika_work/packs-compressed";
const OUT_VIDEO_HOST = process.env.OUT_VIDEO_HOST || OUT_VIDEO_ROOT;
const OUT_PACKS_HOST = process.env.OUT_PACKS_HOST || OUT_PACKS_ROOT;
const PENDING_CLEANUP_ROOT = process.env.PENDING_CLEANUP_ROOT || "/shika_work/pending-cleanup";
const PENDING_CLEANUP_HOST = process.env.PENDING_CLEANUP_HOST || PENDING_CLEANUP_ROOT;
const TMP_ROOT = process.env.TMP_ROOT || "/shika_work/_tmp";
const SSH_KEY = process.env.SSH_KEY || "/keys/shika_encoder_ed25519";
const PUBLIC_DIR = path.join(__dirname, "public");

// Unified Shika Server integration (HTTP API only — never accesses SQLite directly)
const SHIKA_API_URL = (process.env.SHIKA_API_URL || "").replace(/\/+$/, "");
const LIB_VIDEO_DIR = process.env.LIB_VIDEO_DIR || "";
const LIB_PACKS_DIR = process.env.LIB_PACKS_DIR || "";
const INBOX_VIDEO_DIR = process.env.INBOX_VIDEO_DIR || "";
const INBOX_PACKS_DIR = process.env.INBOX_PACKS_DIR || "";
const SHIKA_VIDEO_CONTAINER_PREFIX = (process.env.SHIKA_VIDEO_CONTAINER_PREFIX || "/media").replace(/\/+$/, "");
const SHIKA_PACKS_CONTAINER_PREFIX = (process.env.SHIKA_PACKS_CONTAINER_PREFIX || "/packs-cos").replace(/\/+$/, "");
const SHIKA_INBOX_VIDEO_CONTAINER_PREFIX = (process.env.SHIKA_INBOX_VIDEO_CONTAINER_PREFIX || "/inbox-media").replace(/\/+$/, "");
const SHIKA_INBOX_PACKS_CONTAINER_PREFIX = (process.env.SHIKA_INBOX_PACKS_CONTAINER_PREFIX || "/inbox-packs").replace(/\/+$/, "");

// Configurable browse shortcuts (relative to NAS_RO_ROOT)
const INBOX_VIDEO_REL = process.env.INBOX_VIDEO_REL || "";
const INBOX_PACKS_REL = process.env.INBOX_PACKS_REL || "";
const COMPRESS_WORK_REL = process.env.COMPRESS_WORK_REL || "";
const ARCHIVE_ROOT_REL = process.env.ARCHIVE_ROOT_REL || "";
const TEMP_DOWNLOAD_REL = process.env.TEMP_DOWNLOAD_REL || "";

const VALID_VIDEO_TARGETS = ["m2_m3_cpu", "m3_cpu", "m2_cpu", "s9757_cpu", "s9757_gpu"];
const VALID_PACKS_TARGETS = ["local_vips", "m2_m3_remote", "m3_remote", "m2_remote", "s9757_remote"];

const HAS_M2_M3 = Boolean(REMOTE_NODES.m2 && REMOTE_NODES.m3);
const DEFAULT_VIDEO_TARGET = HAS_M2_M3
  ? "m2_m3_cpu"
  : REMOTE_NODES.m3 ? "m3_cpu"
  : REMOTE_NODES.m2 ? "m2_cpu"
  : REMOTE_NODES.s9757 ? "s9757_cpu"
  : "m2_m3_cpu";
const DEFAULT_PACKS_TARGET = HAS_M2_M3 ? "m2_m3_remote" : "local_vips";

const DEFAULT_VIDEO_SETTINGS = {
  tiers: ["A", "B", "C"],
  target: DEFAULT_VIDEO_TARGET,
  remotePerHost: 2,
  minVmaf: 94,
  maxPercent: 50,
  nSubsample: 4,
  sortOrder: "size_desc",
};

// Scheme A: keep full original resolution, WebP Q92, keep original if compressed > 90%
const DEFAULT_PACKS_SETTINGS = {
  target: DEFAULT_PACKS_TARGET,
  remotePerHost: 1,
  format: "webp",
  quality: 92,
  maxEdge: 0,
  maxPercent: 90,
  concurrency: 2,
  sortOrder: "size_desc",
};

fs.mkdirSync(TASKS_DIR, { recursive: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });
fs.mkdirSync(PENDING_CLEANUP_ROOT, { recursive: true });

// ---------- Path Helpers ----------

function normalizeRelPath(rel) {
  if (!rel) return "";
  const cleaned = String(rel).replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split("/").filter(Boolean);
  for (const seg of parts) {
    if (seg === "." || seg === ".." || seg.includes("\0")) {
      throw new Error("非法路径");
    }
  }
  return parts.join("/");
}

function sanitizeSlug(name, fallback = "task") {
  const s = String(name || "")
    .trim()
    .replace(/[\\/:*?"<>|\0]+/g, "-")
    .replace(/^\.+/, "")
    .replace(/\s+/g, " ")
    .slice(0, 80)
    .trim();
  if (!s || s === "." || s === "..") return fallback;
  return s;
}

function resolveNasPath(rel) {
  const norm = normalizeRelPath(rel);
  const full = norm ? path.join(NAS_RO_ROOT, ...norm.split("/")) : NAS_RO_ROOT;
  const resolved = path.resolve(full);
  const rootResolved = path.resolve(NAS_RO_ROOT);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    throw new Error("路径越界");
  }
  return { norm, abs: resolved };
}

function getTaskTmpDir(taskId) {
  return path.join(TMP_ROOT, `task_${taskId}`);
}

function getTaskOutRoot(taskMeta) {
  const base = taskMeta.type === "packs" ? OUT_PACKS_ROOT : OUT_VIDEO_ROOT;
  return path.join(base, taskMeta.outSubdir);
}

function getTaskOutHostPath(taskMeta) {
  const base = taskMeta.type === "packs" ? OUT_PACKS_HOST : OUT_VIDEO_HOST;
  return `${base}/${taskMeta.outSubdir}`;
}

function getTaskSrcHostPath(taskMeta) {
  return taskMeta.srcRel ? `${NAS_HOST_PREFIX}/${taskMeta.srcRel}` : NAS_HOST_PREFIX;
}

function getDirSizeBytes(dir) {
  let total = 0;
  if (!fs.existsSync(dir)) return 0;
  const walk = (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      try {
        if (e.isDirectory()) walk(p);
        else total += fs.statSync(p).size;
      } catch {}
    }
  };
  walk(dir);
  return total;
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

// ---------- Global Remote Status ----------

function makeEmptyNodeStatus() {
  return { ok: null, checkedAt: null, load: null, availGB: null, containers: [], imgContainers: [], otherContainers: [], gpuUtil: null, gpuMemUsed: null, gpuMemTotal: null, gpuApps: null, error: null };
}

const globalState = {
  storageOk: false,
  remoteStatus: Object.fromEntries(Object.keys(REMOTE_NODES).map((id) => [id, makeEmptyNodeStatus()])),
  reconciling: false,
};

function checkStorageAccess() {
  try {
    const ok = fs.existsSync(NAS_RO_ROOT) && fs.existsSync(OUT_VIDEO_ROOT) && fs.existsSync(OUT_PACKS_ROOT) && fs.existsSync(TMP_ROOT);
    globalState.storageOk = ok;
    return ok;
  } catch {
    globalState.storageOk = false;
    return false;
  }
}

async function pollRemoteNode(nodeId) {
  const node = REMOTE_NODES[nodeId];
  if (!node || !fs.existsSync(SSH_KEY)) return;
  const cmd = [
    "awk '{print \"LOAD=\"$1}' /proc/loadavg",
    "awk '/MemAvailable:/{printf \"AVAIL_GB=%.1f\\n\", $2/1024/1024}' /proc/meminfo",
    `${node.dockerCmd} ps --filter 'name=^/shika-nas-enc-' --format 'NAS_CTR={{.Names}}' 2>/dev/null || true`,
    `${node.dockerCmd} ps --filter 'name=^/shika-nas-img-' --format 'IMG_CTR={{.Names}}' 2>/dev/null || true`,
    `${node.dockerCmd} ps --filter 'name=^/shika-enc-' --format 'WIN_CTR={{.Names}}' 2>/dev/null || true`,
    node.hasGpu
      ? "nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>/dev/null | sed 's/^/GPU=/' || true"
      : "",
    node.hasGpu
      ? "echo GPU_APPS=$(nvidia-smi --query-compute-apps=pid --format=csv,noheader 2>/dev/null | awk '/[0-9]/{c++} END{print c+0}')"
      : "",
  ].filter(Boolean).join("; ");

  try {
    const { stdout } = await sshExec(SSH_KEY, node, cmd, 10000);
    const st = globalState.remoteStatus[nodeId];
    st.ok = true;
    st.error = null;
    st.checkedAt = new Date().toISOString();
    const nasContainers = [];
    const imgContainers = [];
    const otherContainers = [];
    for (const raw of stdout.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("LOAD=")) st.load = Number(line.slice(5));
      else if (line.startsWith("AVAIL_GB=")) st.availGB = Number(line.slice(9));
      else if (line.startsWith("NAS_CTR=")) { const cn = line.slice(8).trim(); if (cn) nasContainers.push(cn); }
      else if (line.startsWith("IMG_CTR=")) { const cn = line.slice(8).trim(); if (cn) imgContainers.push(cn); }
      else if (line.startsWith("WIN_CTR=")) { const cn = line.slice(8).trim(); if (cn) otherContainers.push(cn); }
      else if (line.startsWith("GPU=")) {
        const p = line.slice(4).split(",").map((x) => Number(x.trim()));
        if (p.length >= 3) { st.gpuUtil = p[0]; st.gpuMemUsed = p[1]; st.gpuMemTotal = p[2]; }
      } else if (line.startsWith("GPU_APPS=")) {
        st.gpuApps = Number(line.slice(9));
      }
    }
    st.containers = nasContainers;
    st.imgContainers = imgContainers;
    st.otherContainers = otherContainers;
  } catch (err) {
    const st = globalState.remoteStatus[nodeId];
    st.ok = false;
    st.checkedAt = new Date().toISOString();
    st.error = err.message.slice(0, 120);
  }
}

async function pollAllRemoteNodes() {
  await Promise.all(Object.keys(REMOTE_NODES).map((id) => pollRemoteNode(id)));
}

// ---------- Task Class ----------

const tasks = new Map();

class CompressionTask {
  constructor(dirPath) {
    this.dir = dirPath;
    this.metaFile = path.join(dirPath, "task.json");
    this.queueFile = path.join(dirPath, "queue.json");
    this.stateFile = path.join(dirPath, "state.json");

    this.meta = JSON.parse(fs.readFileSync(this.metaFile, "utf8"));
    this.id = this.meta.id;
    this.type = this.meta.type; // "video" | "packs"
    this.taskHash = crypto.createHash("sha256").update(this.id).digest("hex").slice(0, 4);

    const qRaw = fs.existsSync(this.queueFile) ? JSON.parse(fs.readFileSync(this.queueFile, "utf8")) : { items: [] };
    this.queueItems = qRaw.items || [];
    this.rebuildIndexes();

    const defaultSettings = this.type === "packs" ? DEFAULT_PACKS_SETTINGS : DEFAULT_VIDEO_SETTINGS;
    let st = { settings: { ...defaultSettings }, items: {}, updated_at: null };
    if (fs.existsSync(this.stateFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
        st.settings = { ...defaultSettings, ...(parsed.settings || {}) };
        if (this.type === "video" && !VALID_VIDEO_TARGETS.includes(st.settings.target)) {
          st.settings.target = DEFAULT_VIDEO_SETTINGS.target;
        }
        if (this.type === "packs" && !VALID_PACKS_TARGETS.includes(st.settings.target)) {
          st.settings.target = DEFAULT_PACKS_SETTINGS.target;
        }
        st.items = parsed.items || {};
        st.updated_at = parsed.updated_at || null;
      } catch {}
    }
    // Reset stale local "running" pack items on boot; remote pack items are reattached by reconcileRemoteContainers
    if (this.type === "packs") {
      let changed = false;
      for (const [id, rec] of Object.entries(st.items)) {
        if (rec.status === "running" && !rec.remote) {
          st.items[id] = { status: "pending" };
          changed = true;
        }
      }
      if (changed) writeJsonAtomic(this.stateFile, st);
    }
    this.state = st;

    this.queueActive = false;
    this.stoppingGraceful = false;
    this.stoppingImmediate = false;
    this.scanning = false;
    this.scanProgress = { done: 0, total: 0 };
    this.workers = new Map();
    this.logs = [];
    this.lastError = null;
    this.deleted = false;
  }

  rebuildIndexes() {
    this.queueById = new Map(this.queueItems.map((it) => [it.id, it]));
    this.queueByShortId = new Map(this.queueItems.map((it) => [it.id.slice(0, 8), it]));
    this.stemCount = new Map();
    if (this.type === "video") {
      for (const it of this.queueItems) {
        const p = path.posix.parse(it.rel_path);
        const key = path.posix.join(p.dir, p.name).toLowerCase();
        this.stemCount.set(key, (this.stemCount.get(key) || 0) + 1);
      }
    }
  }

  saveState() {
    if (this.deleted) return;
    this.state.updated_at = new Date().toISOString();
    writeJsonAtomic(this.stateFile, this.state);
  }

  saveQueue() {
    if (this.deleted) return;
    writeJsonAtomic(this.queueFile, { scanned_at: new Date().toISOString(), items: this.queueItems });
  }

  pushLog(text, level = "info") {
    const ts = new Date().toTimeString().slice(0, 8);
    this.logs.push({ ts, level, text });
    if (this.logs.length > 260) this.logs.splice(0, this.logs.length - 260);
  }

  getMode() {
    if (this.scanning) return "scanning";
    if (this.stoppingImmediate) return "stopping_immediate";
    if (this.stoppingGraceful && this.workers.size > 0) return "stopping_graceful";
    if (this.queueActive) return "running";
    if (this.workers.size > 0) return "reattached";
    return "idle";
  }

  getItemRecord(id) {
    return this.state.items[id] || { status: "pending" };
  }

  isItemActive(id) {
    for (const w of this.workers.values()) {
      if (w.itemId === id) return true;
    }
    return false;
  }

  getSrcAbs() {
    return resolveNasPath(this.meta.srcRel).abs;
  }

  getOutAbs() {
    return getTaskOutRoot(this.meta);
  }

  getTmpAbs() {
    return getTaskTmpDir(this.id);
  }

  cleanTmpDir() {
    if (this.workers.size > 0) return;
    try { fs.rmSync(this.getTmpAbs(), { recursive: true, force: true }); } catch {}
  }

  getVideoOutputRelPath(item) {
    const parsed = path.posix.parse(item.rel_path);
    const stemKey = path.posix.join(parsed.dir, parsed.name).toLowerCase();
    const extLower = (parsed.ext || "").toLowerCase();
    if ((this.stemCount.get(stemKey) || 0) > 1 && extLower && extLower !== ".mp4") {
      return path.posix.join(parsed.dir, `${parsed.name}.${extLower.slice(1)}.mp4`);
    }
    return path.posix.join(parsed.dir, `${parsed.name}.mp4`);
  }

  getEligibleQueue() {
    let list = [...this.queueItems];
    if (this.type === "video") {
      const tiers = new Set(this.state.settings.tiers || ["A", "B", "C"]);
      list = list.filter((it) => tiers.has(it.tier));
    }
    if (this.state.settings.sortOrder === "size_asc") list.sort((a, b) => a.size - b.size);
    else list.sort((a, b) => b.size - a.size);
    return list;
  }

  claimNextPendingItem() {
    for (const it of this.getEligibleQueue()) {
      if (this.isItemActive(it.id)) continue;
      if (this.getItemRecord(it.id).status === "pending") return it;
    }
    return null;
  }

  applySettingsPatch(body) {
    const s = this.state.settings;
    if (this.type === "video") {
      if (Array.isArray(body.tiers)) s.tiers = body.tiers.filter((t) => ["A", "B", "C"].includes(t));
      if (VALID_VIDEO_TARGETS.includes(body.target)) s.target = body.target;
      if (body.remotePerHost === 1 || body.remotePerHost === 2) s.remotePerHost = body.remotePerHost;
      if (typeof body.minVmaf === "number" && body.minVmaf >= 80 && body.minVmaf <= 99) s.minVmaf = body.minVmaf;
      if (typeof body.maxPercent === "number" && body.maxPercent >= 20 && body.maxPercent <= 95) s.maxPercent = body.maxPercent;
      if (["size_desc", "size_asc"].includes(body.sortOrder)) s.sortOrder = body.sortOrder;
    } else {
      if (VALID_PACKS_TARGETS.includes(body.target)) s.target = body.target;
      if (body.remotePerHost === 1 || body.remotePerHost === 2) s.remotePerHost = body.remotePerHost;
      if (["webp", "original"].includes(body.format)) s.format = body.format;
      if (typeof body.quality === "number" && body.quality >= 60 && body.quality <= 98) s.quality = body.quality;
      if (typeof body.maxEdge === "number" && [0, 2560, 3200, 4096].includes(body.maxEdge)) s.maxEdge = body.maxEdge;
      if (typeof body.maxPercent === "number" && body.maxPercent >= 30 && body.maxPercent <= 100) s.maxPercent = body.maxPercent;
      if (typeof body.concurrency === "number" && body.concurrency >= 1 && body.concurrency <= 3) s.concurrency = body.concurrency;
      if (["size_desc", "size_asc"].includes(body.sortOrder)) s.sortOrder = body.sortOrder;
    }
    this.saveState();
  }

  async rescanSource() {
    if (this.workers.size > 0 || this.scanning) {
      throw new Error("任务运行或扫描中，请稍后再试");
    }
    const srcAbs = this.getSrcAbs();
    if (!fs.existsSync(srcAbs)) throw new Error(`源目录不存在: ${getTaskSrcHostPath(this.meta)}`);

    this.scanning = true;
    this.scanProgress = { done: 0, total: 0 };
    this.pushLog(`开始扫描源目录：${getTaskSrcHostPath(this.meta)}...`);
    try {
      let scanned;
      if (this.type === "packs") {
        scanned = scanPacksDirectory(srcAbs, this.meta.selectedSubpaths);
      } else {
        scanned = await scanVideoDirectory(srcAbs, this.meta.selectedSubpaths, (d, t) => {
          this.scanProgress = { done: d, total: t };
        });
      }
      // Preserve existing item IDs by matching rel_path so progress stays intact (critical for migrated batch-01!)
      const existingByRel = new Map(this.queueItems.map((it) => [it.rel_path, it]));
      const merged = scanned.map((it) => {
        const old = existingByRel.get(it.rel_path);
        return old ? { ...it, id: old.id } : it;
      });
      this.queueItems = merged;
      this.rebuildIndexes();
      this.saveQueue();
      this.pushLog(`扫描完成：共发现 ${merged.length} 个${this.type === "packs" ? "图包" : "视频"}`, "ok");
      return { count: merged.length };
    } finally {
      this.scanning = false;
    }
  }

  async scanExistingVideoOutputs() {
    if (this.type !== "video") return { matched: 0 };
    if (this.workers.size > 0) throw new Error("有活跃任务时请先停止再核对成品");
    const outRoot = this.getOutAbs();
    let matched = 0;
    for (const it of this.queueItems) {
      const rec = this.getItemRecord(it.id);
      if (rec.status === "done" || this.isItemActive(it.id)) continue;
      const outRel = this.getVideoOutputRelPath(it);
      const fp = path.join(outRoot, ...outRel.split("/"));
      if (!fs.existsSync(fp)) continue;
      try {
        const outSize = fs.statSync(fp).size;
        if (outSize <= 1024 || outSize >= it.size) continue;
        const probe = await ffprobeFile(fp);
        const vStream = (probe.streams || []).find((s) => s.codec_type === "video");
        const outDur = Number(probe.format?.duration || 0);
        if (!vStream || vStream.codec_name !== "hevc") continue;
        if (it.duration > 0 && Math.abs(outDur - it.duration) > 2.5) continue;

        const savedBytes = it.size - outSize;
        const pctOfOrig = Number(((outSize / it.size) * 100).toFixed(1));
        this.state.items[it.id] = {
          status: "done",
          orig_size: it.size,
          out_size: outSize,
          saved_bytes: savedBytes,
          pct_of_orig: pctOfOrig,
          crf: rec.cached_search?.crf || null,
          vmaf: rec.cached_search?.vmaf || null,
          encoder: "synced_from_nas",
          out_rel_path: outRel,
          finished_at: new Date().toISOString(),
        };
        matched++;
      } catch {}
    }
    if (matched > 0) {
      this.saveState();
      this.pushLog(`🔄 核对已有成品完成：新增同步 ${matched} 个已完成视频`, "ok");
    } else {
      this.pushLog("🔄 核对已有成品完成：没有发现未登记的新成品", "info");
    }
    return { matched };
  }

  // ----- Video Execution -----

  getVideoTargetSlots() {
    const target = this.state.settings.target;
    const n = this.state.settings.remotePerHost === 2 ? 2 : 1;
    switch (target) {
      case "m2_cpu": return Array.from({ length: n }, (_, i) => ({ slotKey: `m2_cpu_${i}`, encoder: "x265", nodeId: "m2", label: "m2 CPU" }));
      case "m3_cpu": return Array.from({ length: n }, (_, i) => ({ slotKey: `m3_cpu_${i}`, encoder: "x265", nodeId: "m3", label: "m3 CPU" }));
      case "m2_m3_cpu": {
        const slots = [];
        for (let i = 0; i < n; i++) {
          slots.push({ slotKey: `m3_cpu_${i}`, encoder: "x265", nodeId: "m3", label: "m3 CPU" });
          slots.push({ slotKey: `m2_cpu_${i}`, encoder: "x265", nodeId: "m2", label: "m2 CPU" });
        }
        return slots;
      }
      case "s9757_cpu": return Array.from({ length: n }, (_, i) => ({ slotKey: `s9757_cpu_${i}`, encoder: "x265", nodeId: "s9757", label: "9757 CPU" }));
      case "s9757_gpu": return [{ slotKey: "s9757_gpu_0", encoder: "nvenc", nodeId: "s9757", label: "9757 RTX 3080" }];
      default: return [];
    }
  }

  matchingCachedSearch(rec, targetTag) {
    const cs = rec?.cached_search;
    if (!cs || !cs.crf) return null;
    const encKind = targetTag.endsWith("_gpu") ? "nvenc" : "x265";
    const s = this.state.settings;
    if (cs.encoder === encKind && cs.minVmaf === s.minVmaf && cs.maxPercent <= s.maxPercent) {
      if (encKind === "nvenc" && cs.target && cs.target !== targetTag) return null;
      return cs;
    }
    return null;
  }

  async processVideoItem(slot, item, reattachInfo = null) {
    const node = REMOTE_NODES[slot.nodeId];
    const shortId = item.id.slice(0, 8);
    const srcPath = path.join(this.getSrcAbs(), ...item.rel_path.split("/"));
    const outRel = this.getVideoOutputRelPath(item);
    const finalOutPath = path.join(this.getOutAbs(), ...outRel.split("/"));
    const taskTmpDir = this.getTmpAbs();
    const tmpOutPath = path.join(taskTmpDir, `nas_${shortId}.part`);

    const cname = reattachInfo?.cname || `${CONTAINER_PREFIX}${this.taskHash}-${node.id}-${shortId}`;
    const targetTag = `${node.id}_${slot.encoder === "nvenc" ? "gpu" : "cpu"}`;
    const prevRec = this.getItemRecord(item.id);
    let activeCachedSearch = this.matchingCachedSearch(prevRec, targetTag);

    const ac = new AbortController();
    const t0 = reattachInfo?.startedAt ? new Date(reattachInfo.startedAt).getTime() : Date.now();
    let containerCreatedOrFound = Boolean(reattachInfo);
    let keepContainerOnError = false;

    const worker = {
      workerId: slot.slotKey,
      itemId: item.id,
      name: item.name,
      author: item.author,
      tier: item.tier,
      size: item.size,
      duration: item.duration,
      width: item.width,
      height: item.height,
      mbps: item.mbps,
      nodeId: node.id,
      nodeLabel: slot.label,
      cname,
      stage: reattachInfo ? "reattached" : "starting_container",
      stageDetail: reattachInfo ? `已自动重连远程容器 ${cname}，正在读取进度...` : "正在启动远程隔离容器...",
      progressPct: 0,
      startedAt: t0,
      crf: activeCachedSearch?.crf || null,
      vmaf: activeCachedSearch?.vmaf || null,
      reattached: Boolean(reattachInfo),
      abortController: ac,
    };
    this.workers.set(slot.slotKey, worker);

    try {
      let origSize = reattachInfo?.origSize || item.size;

      if (!reattachInfo) {
        if (!fs.existsSync(srcPath)) throw new Error(`NAS 原文件不存在: ${item.rel_path}`);
        origSize = fs.statSync(srcPath).size;

        if (node.hasGpu && slot.encoder === "nvenc") {
          const gchk = await sshExec(SSH_KEY, node, "nvidia-smi --query-compute-apps=pid,process_name --format=csv,noheader 2>/dev/null || true", 10000);
          if (gchk.stdout.trim()) {
            throw new Error(`检测到 ${node.label} 显卡正在运行实验进程（${gchk.stdout.trim().split(/\r?\n/)[0]}），已自动拦截 GPU 编码！`);
          }
        }

        this.pushLog(`=== [${slot.label}] 开始处理 [${item.tier}档] ${item.author} / ${item.name} (${(origSize / 1024 / 1024).toFixed(1)} MB) ===`);
        worker.stage = "starting_container";
        worker.stageDetail = `在 ${node.label} 启动零残留隔离容器 ${cname}...`;

        await destroyRemoteContainer(SSH_KEY, node, cname);
        const flags = [
          "run", "-d", "--rm",
          "--name", cname,
          "--log-driver=none",
          "--network=none",
          `--cpus=${slot.encoder === "nvenc" ? 16 : node.cpus}`,
          `--memory=${node.memory}`,
          "--cpu-shares=256",
          "--oom-score-adj=900",
        ];
        if (node.needsSeccompUnconfined) flags.push("--security-opt", "seccomp=unconfined");
        if (node.hasGpu) {
          if (slot.encoder === "nvenc") {
            flags.push("--runtime=nvidia", "-e", "NVIDIA_VISIBLE_DEVICES=all", "-e", "NVIDIA_DRIVER_CAPABILITIES=video,compute,utility");
          } else if (node.cpuRuntimeRunc) {
            flags.push("--runtime=runc", "-e", "NVIDIA_VISIBLE_DEVICES=none");
          } else {
            flags.push("-e", "NVIDIA_VISIBLE_DEVICES=none");
          }
        }
        flags.push(REMOTE_IMAGE, "sleep", "259200");

        await sshExec(SSH_KEY, node, `${node.dockerCmd} ${flags.join(" ")}`, 25000);
        containerCreatedOrFound = true;

        worker.stage = "uploading_remote";
        worker.progressPct = 0;
        worker.stageDetail = `NAS 直推原片到 ${node.label} 容器...`;
        await sshStreamUpload(
          SSH_KEY,
          node,
          `${node.dockerCmd} exec -i ${cname} sh -c 'cat > /work/in.mp4'`,
          srcPath,
          origSize,
          (sent, total) => {
            const pct = total > 0 ? Math.round((sent / total) * 100) : 0;
            worker.progressPct = pct;
            worker.stageDetail = `NAS 直推 ${node.label} ${pct}% (${(sent / 1024 / 1024).toFixed(0)} / ${(total / 1024 / 1024).toFixed(0)} MB)`;
          },
          ac.signal
        );

        const szChk = await sshExec(SSH_KEY, node, `${node.dockerCmd} exec ${cname} stat -c %s /work/in.mp4`, 15000);
        const remoteInSize = Number(szChk.stdout.trim());
        if (remoteInSize !== origSize) throw new Error(`容器内原片大小不一致: NAS ${origSize} vs 容器 ${remoteInSize}`);

        const metaJson = JSON.stringify({
          owner: "nas",
          taskId: this.id,
          id: item.id,
          nodeId: node.id,
          encoder: slot.encoder,
          origSize,
          startedAt: new Date(t0).toISOString(),
          crf: activeCachedSearch?.crf || null,
        });
        await sshWriteContainerFile(SSH_KEY, node, cname, "/work/meta.json", metaJson);

        const innerCmd = buildRemoteAbAv1ShellCmd(item, node, slot.encoder, this.state.settings, activeCachedSearch);
        await sshExec(SSH_KEY, node, `${node.dockerCmd} exec -d ${cname} sh -c '${innerCmd.replace(/'/g, "'\\''")}'`, 20000);

        this.state.items[item.id] = {
          status: "running",
          started_at: new Date(t0).toISOString(),
          remote: { nodeId: node.id, cname, encoder: slot.encoder, origSize, startedAt: new Date(t0).toISOString() },
          ...(activeCachedSearch ? { cached_search: activeCachedSearch } : {}),
        };
        this.saveState();
        this.pushLog(`[${slot.label}] ✓ 已在隔离容器 ${cname} 后台启动转码${activeCachedSearch ? ` (复用 CRF ${activeCachedSearch.crf})` : ""}`, "ok");
      } else {
        this.pushLog(`🔗 [${slot.label}] 自动重连 NAS 远程容器 ${cname}（${item.name}）`, "ok");
      }

      let sshFailStreak = 0;
      let lastLoggedStage = "";
      let exitCode = null;
      let finalLogTail = "";
      let finalOutSize = 0;

      while (true) {
        if (ac.signal.aborted) throw new Error("ABORTED");
        const pollScript = [
          `if ! ${node.dockerCmd} inspect -f '{{.State.Running}}' ${cname} 2>/dev/null | grep -qx true; then echo "STATE=GONE"; exit 0; fi`,
          `echo "STATE=ALIVE"`,
          `${node.dockerCmd} exec ${cname} sh -c 'if [ -f /work/exit_code ]; then echo "EXIT=$(cat /work/exit_code)"; else echo "EXIT=RUNNING"; fi; echo "OUT_BYTES=$(stat -c %s /work/out.mp4 2>/dev/null || echo 0)"; echo "TMP_BYTES=$(stat -c %s /work/.tmp.ab-av1-encoding.out.mp4 2>/dev/null || echo 0)"; echo "---LOG---"; tail -c 6144 /work/run.log 2>/dev/null || true'`,
        ].join("; ");

        let pollOut = "";
        try {
          const res = await sshExec(SSH_KEY, node, pollScript, 15000);
          pollOut = res.stdout;
          sshFailStreak = 0;
        } catch (err) {
          sshFailStreak++;
          worker.stageDetail = `等待重连 ${node.label}（网络波动第 ${sshFailStreak} 次）...`;
          if (sshFailStreak >= 20) throw new Error(`连续 20 次无法联系 ${node.label}: ${err.message}`);
          await sleep(4000, ac.signal);
          continue;
        }

        if (pollOut.includes("STATE=GONE")) throw new Error(`远程容器 ${cname} 已意外消失（可能被 OOM 或手动销毁）`);

        const [headerPart, logPart = ""] = pollOut.split("---LOG---");
        const mExit = headerPart.match(/EXIT=(\S+)/);
        const mOut = headerPart.match(/OUT_BYTES=(\d+)/);
        const mTmp = headerPart.match(/TMP_BYTES=(\d+)/);
        const exitStr = mExit ? mExit[1] : "RUNNING";
        const outBytes = mOut ? Number(mOut[1]) : 0;
        const tmpBytes = mTmp ? Number(mTmp[1]) : 0;

        const parsed = parseRemoteRunLog(logPart);
        if (parsed.crf) worker.crf = parsed.crf;
        if (parsed.vmaf) worker.vmaf = parsed.vmaf;

        if (parsed.encodingStarted && parsed.crf && !activeCachedSearch) {
          activeCachedSearch = {
            crf: parsed.crf,
            vmaf: parsed.vmaf,
            encoder: slot.encoder,
            target: targetTag,
            minVmaf: this.state.settings.minVmaf,
            maxPercent: this.state.settings.maxPercent,
          };
          if (this.state.items[item.id]) {
            this.state.items[item.id].cached_search = activeCachedSearch;
            this.saveState();
          }
          this.pushLog(`[${slot.label}] 探测锁定 CRF ${parsed.crf} (VMAF ${parsed.vmaf || "?"})，已开始全片编码`);
        }

        if (parsed.encodingStarted) {
          worker.stage = "encoding";
          const written = outBytes > 0 ? outBytes : tmpBytes;
          if (parsed.logPct !== null) {
            worker.progressPct = Math.min(99, Math.max(0, parsed.logPct));
            worker.stageDetail = `容器编码 ${parsed.logPct}%${parsed.fps ? ` · ${parsed.fps} fps` : ""}${parsed.eta ? ` · ETA ${parsed.eta}` : ""} (已写 ${(written / 1024 / 1024).toFixed(0)} MB)${worker.crf ? ` · CRF ${worker.crf}` : ""}`;
          } else if (parsed.predictedBytes > 0 && written > 0) {
            const pct = Math.min(98, Math.max(1, Math.round((written / parsed.predictedBytes) * 100)));
            worker.progressPct = pct;
            worker.stageDetail = `容器编码中 ~${pct}% (${(written / 1024 / 1024).toFixed(0)} / 预估 ${(parsed.predictedBytes / 1024 / 1024).toFixed(0)} MB)${worker.crf ? ` · CRF ${worker.crf}` : ""}`;
          } else {
            worker.stageDetail = `容器全片编码中 (已写出 ${(written / 1024 / 1024).toFixed(1)} MB)${worker.crf ? ` · CRF ${worker.crf}` : ""}`;
          }
        } else {
          worker.stage = "searching";
          worker.stageDetail = parsed.stageDetail;
          if (parsed.stageDetail !== lastLoggedStage && parsed.stageDetail.startsWith("探测 CRF")) {
            lastLoggedStage = parsed.stageDetail;
            this.pushLog(`[${slot.label}] ${parsed.stageDetail}`);
          }
        }

        if (exitStr !== "RUNNING") {
          exitCode = Number(exitStr);
          finalLogTail = parsed.tail;
          finalOutSize = outBytes;
          break;
        }
        await sleep(3000, ac.signal);
      }

      if (exitCode !== 0) {
        const lowerTail = finalLogTail.toLowerCase();
        if (
          !activeCachedSearch &&
          (lowerTail.includes("failed to find a suitable crf") ||
            lowerTail.includes("no suitable crf") ||
            lowerTail.includes("max-encoded-percent") ||
            lowerTail.includes("exceeds max"))
        ) {
          const elapsedSec = Math.round((Date.now() - t0) / 1000);
          this.state.items[item.id] = {
            status: "skipped",
            reason: `未满足 VMAF≥${this.state.settings.minVmaf} 且体积≤${this.state.settings.maxPercent}%（保留原片）`,
            elapsed_sec: elapsedSec,
            finished_at: new Date().toISOString(),
          };
          this.saveState();
          await destroyRemoteContainer(SSH_KEY, node, cname);
          this.pushLog(`[${slot.label}] 跳过（未满足 ≤${this.state.settings.maxPercent}% 门槛）：${item.name}`, "warn");
          return;
        }
        await destroyRemoteContainer(SSH_KEY, node, cname);
        throw new Error(`远程容器 ab-av1 退出码 ${exitCode}: ${finalLogTail.slice(-600)}`);
      }

      if (finalOutSize <= 0) {
        await destroyRemoteContainer(SSH_KEY, node, cname);
        throw new Error("远程容器未产出有效 /work/out.mp4");
      }

      keepContainerOnError = true;
      fs.mkdirSync(taskTmpDir, { recursive: true });
      fs.rmSync(tmpOutPath, { force: true });
      const dlRes = await downloadRemoteOutputWithRetry(
        SSH_KEY, node, cname, tmpOutPath, finalOutSize, worker,
        (msg, lvl) => this.pushLog(msg, lvl), ac.signal
      );

      worker.stage = "verifying";
      worker.progressPct = 100;
      worker.stageDetail = "校验成品 HEVC 格式与时长...";
      const probe = await ffprobeFile(tmpOutPath);
      const outDur = Number(probe.format?.duration || 0);
      const outSize = dlRes.size;
      const vStream = (probe.streams || []).find((s) => s.codec_type === "video");
      if (!vStream || vStream.codec_name !== "hevc") throw new Error(`成品视频编码异常: ${vStream?.codec_name || "none"}`);
      if (item.duration > 0 && Math.abs(outDur - item.duration) > 2.5) {
        throw new Error(`成品时长偏差过大: 原 ${item.duration.toFixed(1)}s vs 现 ${outDur.toFixed(1)}s`);
      }

      const elapsedSec = Math.round((Date.now() - t0) / 1000);
      if (outSize <= 0 || outSize >= origSize) {
        fs.rmSync(tmpOutPath, { force: true });
        this.state.items[item.id] = { status: "skipped", reason: "成品未小于原片，保留原片", elapsed_sec: elapsedSec, finished_at: new Date().toISOString() };
        this.saveState();
        await destroyRemoteContainer(SSH_KEY, node, cname);
        this.pushLog(`[${slot.label}] 跳过（成品未缩小）：${item.name}`, "warn");
        return;
      }

      fs.mkdirSync(path.dirname(finalOutPath), { recursive: true });
      if (fs.existsSync(finalOutPath)) fs.rmSync(finalOutPath, { force: true });
      fs.renameSync(tmpOutPath, finalOutPath);

      const savedBytes = origSize - outSize;
      const pctOfOrig = Number(((outSize / origSize) * 100).toFixed(1));
      this.state.items[item.id] = {
        status: "done",
        orig_size: origSize,
        out_size: outSize,
        saved_bytes: savedBytes,
        pct_of_orig: pctOfOrig,
        crf: worker.crf,
        vmaf: worker.vmaf,
        encoder: targetTag,
        out_rel_path: outRel,
        out_sha256: dlRes.sha256,
        elapsed_sec: elapsedSec,
        finished_at: new Date().toISOString(),
      };
      this.saveState();
      await destroyRemoteContainer(SSH_KEY, node, cname);
      this.pushLog(
        `✓ [${slot.label}] 完成：${item.name} | ${(origSize / 1024 / 1024).toFixed(1)}MB -> ${(outSize / 1024 / 1024).toFixed(1)}MB (${pctOfOrig}%, 省 ${(savedBytes / 1024 / 1024).toFixed(1)}MB) · ${elapsedSec}s`,
        "ok"
      );
    } catch (err) {
      if (err.message === "ABORTED" || ac.signal.aborted) {
        if (containerCreatedOrFound) await destroyRemoteContainer(SSH_KEY, node, cname);
        if (!this.deleted) {
          this.state.items[item.id] = activeCachedSearch ? { status: "pending", cached_search: activeCachedSearch } : { status: "pending" };
          this.saveState();
          this.pushLog(`⏹ [${slot.label}] 已中止并销毁远程容器 ${cname}`, "warn");
        }
      } else {
        const preserved = containerCreatedOrFound && keepContainerOnError;
        if (containerCreatedOrFound && !keepContainerOnError) await destroyRemoteContainer(SSH_KEY, node, cname);
        const elapsedSec = Math.round((Date.now() - t0) / 1000);
        if (!this.deleted) {
          this.state.items[item.id] = {
            status: "failed",
            error: preserved ? `${err.message}（成品仍保留在远程容器 ${cname} 内，可重连拉取）` : err.message,
            elapsed_sec: elapsedSec,
            finished_at: new Date().toISOString(),
            ...(preserved ? { remote: { nodeId: node.id, cname, encoder: slot.encoder, origSize, startedAt: new Date(t0).toISOString() } } : {}),
            ...(activeCachedSearch ? { cached_search: activeCachedSearch } : {}),
          };
          this.saveState();
          this.pushLog(`✗ [${slot.label}] 失败：${item.name} -> ${err.message}`, "error");
        }
      }
    } finally {
      this.workers.delete(slot.slotKey);
      try { fs.rmSync(tmpOutPath, { force: true }); } catch {}
      pollRemoteNode(node.id).catch(() => {});
    }
  }

  // ----- Image Pack Execution -----

  async processPackItem(slotKey, pack) {
    const ac = new AbortController();
    const t0 = Date.now();
    const worker = {
      workerId: slotKey,
      itemId: pack.id,
      name: pack.name,
      size: pack.size,
      image_count: pack.image_count,
      nodeLabel: "NAS libvips",
      stage: "compressing",
      stageDetail: `准备压缩 ${pack.image_count} 张图片...`,
      progressPct: 0,
      startedAt: t0,
      abortController: ac,
    };
    this.workers.set(slotKey, worker);

    try {
      this.state.items[pack.id] = { status: "running", started_at: new Date(t0).toISOString() };
      this.saveState();
      this.pushLog(`=== [图包] 开始压缩：${pack.name} (${pack.image_count} 张 · ${(pack.size / 1024 / 1024).toFixed(1)} MB) ===`);

      const res = await compressSinglePack({
        pack,
        srcRoot: this.getSrcAbs(),
        outRoot: this.getOutAbs(),
        tmpDir: this.getTmpAbs(),
        settings: this.state.settings,
        signal: ac.signal,
        onProgress: (done, total, origB, outB, curName) => {
          worker.progressPct = total > 0 ? Math.round((done / total) * 100) : 0;
          const savedMB = Math.max(0, origB - outB) / 1024 / 1024;
          worker.stageDetail = `处理中 ${done} / ${total} 张 · 已省 ${savedMB.toFixed(1)} MB · ${curName}`;
        },
      });

      const elapsedSec = Math.round((Date.now() - t0) / 1000);
      this.state.items[pack.id] = {
        status: "done",
        orig_size: res.origBytes,
        out_size: res.outBytes,
        saved_bytes: res.savedBytes,
        pct_of_orig: res.pctOfOrig,
        compressed_count: res.compressedCount,
        copied_count: res.copiedCount,
        failed_imgs: res.failedImgs,
        elapsed_sec: elapsedSec,
        finished_at: new Date().toISOString(),
      };
      this.saveState();
      this.pushLog(
        `✓ [图包] 完成：${pack.name} | ${(res.origBytes / 1024 / 1024).toFixed(1)}MB -> ${(res.outBytes / 1024 / 1024).toFixed(1)}MB (${res.pctOfOrig}%, 省 ${(res.savedBytes / 1024 / 1024).toFixed(1)}MB · 压 ${res.compressedCount}/保原 ${res.copiedCount}) · ${elapsedSec}s`,
        "ok"
      );
    } catch (err) {
      if (err.message === "ABORTED" || ac.signal.aborted) {
        if (!this.deleted) {
          this.state.items[pack.id] = { status: "pending" };
          this.saveState();
          this.pushLog(`⏹ [图包] 已中止：${pack.name}（已写出图片保留，下次续跑自动跳过已完成图片）`, "warn");
        }
      } else {
        const elapsedSec = Math.round((Date.now() - t0) / 1000);
        if (!this.deleted) {
          this.state.items[pack.id] = { status: "failed", error: err.message, elapsed_sec: elapsedSec, finished_at: new Date().toISOString() };
          this.saveState();
          this.pushLog(`✗ [图包] 失败：${pack.name} -> ${err.message}`, "error");
        }
      }
    } finally {
      this.workers.delete(slotKey);
    }
  }

  getPacksTargetSlots() {
    const target = this.state.settings.target || "local_vips";
    if (target === "local_vips") {
      const conc = Math.min(3, Math.max(1, Number(this.state.settings.concurrency || 2)));
      return Array.from({ length: conc }, (_, i) => ({ slotKey: `pack_local_${i}`, execMode: "local", nodeId: null, label: "NAS libvips" }));
    }
    const n = this.state.settings.remotePerHost === 2 ? 2 : 1;
    switch (target) {
      case "m2_remote": return Array.from({ length: n }, (_, i) => ({ slotKey: `pack_m2_${i}`, execMode: "remote", nodeId: "m2", label: "m2 图包容器" }));
      case "m3_remote": return Array.from({ length: n }, (_, i) => ({ slotKey: `pack_m3_${i}`, execMode: "remote", nodeId: "m3", label: "m3 图包容器" }));
      case "m2_m3_remote": {
        const slots = [];
        for (let i = 0; i < n; i++) {
          slots.push({ slotKey: `pack_m3_${i}`, execMode: "remote", nodeId: "m3", label: "m3 图包容器" });
          slots.push({ slotKey: `pack_m2_${i}`, execMode: "remote", nodeId: "m2", label: "m2 图包容器" });
        }
        return slots;
      }
      case "s9757_remote": return Array.from({ length: n }, (_, i) => ({ slotKey: `pack_s9757_${i}`, execMode: "remote", nodeId: "s9757", label: "9757 图包容器" }));
      default: return [];
    }
  }

  async processPackItemRemote(slot, pack, reattachInfo = null) {
    const node = REMOTE_NODES[slot.nodeId];
    const shortId = pack.id.slice(0, 8);
    const packSrcDir = pack.rel_path ? path.join(this.getSrcAbs(), ...pack.rel_path.split("/")) : this.getSrcAbs();
    const packOutDir = pack.rel_path ? path.join(this.getOutAbs(), ...pack.rel_path.split("/")) : this.getOutAbs();
    const taskTmpDir = this.getTmpAbs();
    const tmpTarPath = path.join(taskTmpDir, `pack_${shortId}.tar`);
    const extractDir = path.join(taskTmpDir, `extract_${shortId}`);
    const cname = reattachInfo?.cname || `${IMG_CONTAINER_PREFIX}${this.taskHash}-${node.id}-${shortId}`;

    const ac = new AbortController();
    const t0 = reattachInfo?.startedAt ? new Date(reattachInfo.startedAt).getTime() : Date.now();
    let containerCreatedOrFound = Boolean(reattachInfo);
    let keepContainerOnError = false;

    const worker = {
      workerId: slot.slotKey,
      itemId: pack.id,
      name: pack.name,
      size: pack.size,
      image_count: pack.image_count,
      nodeId: node.id,
      nodeLabel: slot.label,
      cname,
      stage: reattachInfo ? "reattached" : "starting_container",
      stageDetail: reattachInfo ? `已自动重连远程图包容器 ${cname}，正在读取进度...` : "正在启动远程图包无残留容器...",
      progressPct: 0,
      startedAt: t0,
      reattached: Boolean(reattachInfo),
      abortController: ac,
    };
    this.workers.set(slot.slotKey, worker);

    try {
      let origSize = reattachInfo?.origSize || pack.size;

      if (!reattachInfo) {
        if (!fs.existsSync(packSrcDir)) throw new Error(`源图包目录不存在: ${pack.rel_path || "."}`);
        const listed = listPackRelativeFiles(packSrcDir, Boolean(pack.directOnly));
        if (!listed.rels.length) throw new Error("图包目录内没有可处理文件");
        origSize = listed.totalBytes;

        this.pushLog(`=== [${slot.label}] 开始远程压缩图包：${pack.name} (${pack.image_count} 张 · ${(origSize / 1024 / 1024).toFixed(1)} MB) ===`);
        worker.stage = "starting_container";
        worker.stageDetail = `在 ${node.label} 启动零残留图包容器 ${cname}...`;

        await destroyRemoteContainer(SSH_KEY, node, cname);
        const flags = [
          "run", "-d", "--rm",
          "--name", cname,
          "--log-driver=none",
          "--network=none",
          "--cpus=16",
          `--memory=${node.packMemory || "12g"}`,
          "--cpu-shares=256",
          "--oom-score-adj=900",
        ];
        if (node.needsSeccompUnconfined) flags.push("--security-opt", "seccomp=unconfined");
        if (node.cpuRuntimeRunc) flags.push("--runtime=runc", "-e", "NVIDIA_VISIBLE_DEVICES=none");
        flags.push(REMOTE_IMG_IMAGE, "sleep", "259200");

        await sshExec(SSH_KEY, node, `${node.dockerCmd} ${flags.join(" ")}`, 25000);
        containerCreatedOrFound = true;

        worker.stage = "uploading_remote";
        worker.progressPct = 0;
        worker.stageDetail = `NAS tar 流式直推图包到 ${node.label} (${(origSize / 1024 / 1024).toFixed(1)} MB)...`;
        await sshStreamTarDirUpload(
          SSH_KEY,
          node,
          `${node.dockerCmd} exec -i ${cname} sh -c 'mkdir -p /work/in /work/out /work/_tmp && tar -xf - -C /work/in'`,
          packSrcDir,
          listed.rels,
          origSize,
          (sent, total) => {
            const pct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 0;
            worker.progressPct = pct;
            worker.stageDetail = `NAS 直推图包到 ${node.label} ${pct}% (${(sent / 1024 / 1024).toFixed(0)} / ${(total / 1024 / 1024).toFixed(0)} MB)`;
          },
          ac.signal
        );

        const cfgJson = JSON.stringify({
          format: this.state.settings.format || "webp",
          quality: this.state.settings.quality || 85,
          maxEdge: Number(this.state.settings.maxEdge ?? 3200),
          maxPercent: this.state.settings.maxPercent || 90,
          workers: 12,
        });
        const metaJson = JSON.stringify({
          owner: "nas",
          kind: "pack",
          taskId: this.id,
          id: pack.id,
          nodeId: node.id,
          origSize,
          startedAt: new Date(t0).toISOString(),
        });
        await sshWriteContainerFile(SSH_KEY, node, cname, "/work/config.json", cfgJson);
        await sshWriteContainerFile(SSH_KEY, node, cname, "/work/meta.json", metaJson);

        await sshExec(
          SSH_KEY,
          node,
          `${node.dockerCmd} exec -d ${cname} sh -c 'python3 /usr/local/bin/compress_pack.py > /work/run.log 2>&1; echo $? > /work/exit_code'`,
          20000
        );

        this.state.items[pack.id] = {
          status: "running",
          started_at: new Date(t0).toISOString(),
          remote: { kind: "pack", nodeId: node.id, cname, origSize, startedAt: new Date(t0).toISOString() },
        };
        this.saveState();
        this.pushLog(`[${slot.label}] ✓ 已在远程隔离容器 ${cname} 启动 12 路并行压图`, "ok");
      } else {
        this.pushLog(`🔗 [${slot.label}] 自动重连远程图包容器 ${cname}（${pack.name}）`, "ok");
      }

      let sshFailStreak = 0;
      let exitCode = null;
      let tarBytes = 0;
      let resObj = null;
      let logTail = "";

      while (true) {
        if (ac.signal.aborted) throw new Error("ABORTED");
        const pollScript = [
          `if ! ${node.dockerCmd} inspect -f '{{.State.Running}}' ${cname} 2>/dev/null | grep -qx true; then echo "STATE=GONE"; exit 0; fi`,
          `echo "STATE=ALIVE"`,
          `${node.dockerCmd} exec ${cname} sh -c 'if [ -f /work/exit_code ]; then echo "EXIT=$(cat /work/exit_code)"; else echo "EXIT=RUNNING"; fi; echo "TAR_BYTES=$(stat -c %s /work/out.tar 2>/dev/null || echo 0)"; echo "PROG=$(cat /work/progress.json 2>/dev/null || echo {})"; echo "RES=$(cat /work/result.json 2>/dev/null || echo {})"; echo "---LOG---"; tail -c 2048 /work/run.log 2>/dev/null || true'`,
        ].join("; ");

        let pollOut = "";
        try {
          const r = await sshExec(SSH_KEY, node, pollScript, 15000);
          pollOut = r.stdout;
          sshFailStreak = 0;
        } catch (err) {
          sshFailStreak++;
          worker.stageDetail = `等待重连 ${node.label}（网络波动第 ${sshFailStreak} 次）...`;
          if (sshFailStreak >= 20) throw new Error(`连续 20 次无法联系 ${node.label}: ${err.message}`);
          await sleep(3000, ac.signal);
          continue;
        }

        if (pollOut.includes("STATE=GONE")) throw new Error(`远程容器 ${cname} 已意外消失`);

        const [headPart, logPart = ""] = pollOut.split("---LOG---");
        const mExit = headPart.match(/EXIT=(\S+)/);
        const mTar = headPart.match(/TAR_BYTES=(\d+)/);
        const mProg = headPart.match(/PROG=(\{.*\})/);
        const mRes = headPart.match(/RES=(\{.*\})/);
        const exitStr = mExit ? mExit[1] : "RUNNING";
        tarBytes = mTar ? Number(mTar[1]) : 0;

        if (mProg) {
          try {
            const p = JSON.parse(mProg[1]);
            if (p.total > 0) {
              worker.stage = p.stage === "packing" ? "packing" : "compressing";
              worker.progressPct = p.stage === "packing" ? 99 : Math.min(98, Math.round((p.done / p.total) * 100));
              const savedMB = Math.max(0, (p.origBytes || 0) - (p.outBytes || 0)) / 1024 / 1024;
              worker.stageDetail = p.stage === "packing"
                ? `远程打包回传流 (${p.done}/${p.total} 张 · 已省 ${savedMB.toFixed(1)} MB)...`
                : `远程 12 路压图 ${p.done}/${p.total} 张 · 已省 ${savedMB.toFixed(1)} MB · ${p.current || ""}`;
            }
          } catch {}
        }

        if (exitStr !== "RUNNING") {
          exitCode = Number(exitStr);
          logTail = logPart.trim();
          if (mRes) { try { resObj = JSON.parse(mRes[1]); } catch {} }
          break;
        }
        await sleep(2500, ac.signal);
      }

      if (exitCode !== 0) {
        await destroyRemoteContainer(SSH_KEY, node, cname);
        throw new Error(`远程图包容器退出码 ${exitCode}: ${logTail.slice(-400)}`);
      }
      if (tarBytes <= 0) {
        await destroyRemoteContainer(SSH_KEY, node, cname);
        throw new Error("远程容器未产出有效的 /work/out.tar");
      }

      keepContainerOnError = true;
      fs.mkdirSync(taskTmpDir, { recursive: true });
      try { fs.rmSync(tmpTarPath, { force: true }); } catch {}
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}

      await downloadRemoteOutputWithRetry(
        SSH_KEY, node, cname, tmpTarPath, tarBytes, worker,
        (msg, lvl) => this.pushLog(msg, lvl), ac.signal, "/work/out.tar"
      );

      worker.stage = "extracting";
      worker.progressPct = 100;
      worker.stageDetail = "正在校验并原子落盘至 NAS 成品目录...";
      await extractTarFile(tmpTarPath, extractDir, ac.signal);
      const movedCount = moveExtractedTree(extractDir, packOutDir);

      const elapsedSec = Math.round((Date.now() - t0) / 1000);
      const finalOrig = resObj?.origBytes ?? origSize;
      const finalOut = resObj?.outBytes ?? 0;
      const finalSaved = resObj?.savedBytes ?? Math.max(0, finalOrig - finalOut);
      const finalPct = resObj?.pctOfOrig ?? (finalOrig > 0 ? Number(((finalOut / finalOrig) * 100).toFixed(1)) : 100);

      this.state.items[pack.id] = {
        status: "done",
        orig_size: finalOrig,
        out_size: finalOut,
        saved_bytes: finalSaved,
        pct_of_orig: finalPct,
        compressed_count: resObj?.compressedCount ?? movedCount,
        copied_count: resObj?.copiedCount ?? 0,
        failed_imgs: resObj?.failedImgs ?? 0,
        encoder: `${node.id}_remote`,
        elapsed_sec: elapsedSec,
        finished_at: new Date().toISOString(),
      };
      this.saveState();
      await destroyRemoteContainer(SSH_KEY, node, cname);
      this.pushLog(
        `✓ [${slot.label}] 完成：${pack.name} | ${(finalOrig / 1024 / 1024).toFixed(1)}MB -> ${(finalOut / 1024 / 1024).toFixed(1)}MB (${finalPct}%, 省 ${(finalSaved / 1024 / 1024).toFixed(1)}MB · 压 ${resObj?.compressedCount ?? movedCount}/保原 ${resObj?.copiedCount ?? 0}) · ${elapsedSec}s`,
        "ok"
      );
    } catch (err) {
      if (err.message === "ABORTED" || ac.signal.aborted) {
        if (containerCreatedOrFound) await destroyRemoteContainer(SSH_KEY, node, cname);
        if (!this.deleted) {
          this.state.items[pack.id] = { status: "pending" };
          this.saveState();
          this.pushLog(`⏹ [${slot.label}] 已中止并销毁远程图包容器 ${cname}`, "warn");
        }
      } else {
        const preserved = containerCreatedOrFound && keepContainerOnError;
        if (containerCreatedOrFound && !keepContainerOnError) await destroyRemoteContainer(SSH_KEY, node, cname);
        const elapsedSec = Math.round((Date.now() - t0) / 1000);
        if (!this.deleted) {
          this.state.items[pack.id] = {
            status: "failed",
            error: preserved ? `${err.message}（成品 tar 仍保留在远程容器 ${cname} 内，可重连拉取）` : err.message,
            elapsed_sec: elapsedSec,
            finished_at: new Date().toISOString(),
            ...(preserved ? { remote: { kind: "pack", nodeId: node.id, cname, origSize, startedAt: new Date(t0).toISOString() } } : {}),
          };
          this.saveState();
          this.pushLog(`✗ [${slot.label}] 失败：${pack.name} -> ${err.message}`, "error");
        }
      }
    } finally {
      this.workers.delete(slot.slotKey);
      try { fs.rmSync(tmpTarPath, { force: true }); } catch {}
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
      pollRemoteNode(node.id).catch(() => {});
    }
  }

  // ----- Slot Loop & Controls -----

  async runSlotLoop(slot, initialItem = null, initialReattach = null) {
    let processedHere = 0;
    try {
      if (initialItem) {
        if (this.type === "packs") {
          if (slot.execMode === "remote") await this.processPackItemRemote(slot, initialItem, initialReattach);
          else await this.processPackItem(slot.slotKey, initialItem);
        } else {
          await this.processVideoItem(slot, initialItem, initialReattach);
        }
        processedHere++;
      }
      while (this.queueActive && !this.stoppingGraceful && !this.stoppingImmediate && !this.deleted) {
        if (!checkStorageAccess()) {
          this.lastError = "NAS 挂载路径不可访问，已自动暂停";
          this.pushLog(this.lastError, "error");
          this.queueActive = false;
          break;
        }
        const nextItem = this.claimNextPendingItem();
        if (!nextItem) break;
        if (this.type === "packs") {
          if (slot.execMode === "remote") await this.processPackItemRemote(slot, nextItem, null);
          else await this.processPackItem(slot.slotKey, nextItem);
        } else {
          await this.processVideoItem(slot, nextItem, null);
        }
        processedHere++;
      }
    } finally {
      if (this.workers.size === 0) {
        const wasQueueActive = this.queueActive;
        const wasGraceful = this.stoppingGraceful;
        this.queueActive = false;
        this.stoppingGraceful = false;
        this.stoppingImmediate = false;
        this.cleanTmpDir();

        if (!this.deleted) {
          if (wasGraceful) {
            this.pushLog("⏸ 已在当前项完成后停止，临时目录已清理。", "info");
          } else if (wasQueueActive && processedHere > 0 && !this.claimNextPendingItem()) {
            const sel = this.getEligibleQueue();
            let d = 0, sk = 0, f = 0;
            for (const it of sel) {
              const s = this.getItemRecord(it.id).status;
              if (s === "done") d++;
              else if (s === "skipped") sk++;
              else if (s === "failed") f++;
            }
            if (f > 0) this.pushLog(`⚠ 任务队列已跑完：完成 ${d} · 跳过 ${sk} · 失败 ${f}（临时文件已清空）`, "warn");
            else this.pushLog(`🎉 任务全部处理完毕：完成 ${d} · 跳过 ${sk} · 失败 0（临时文件已清空）！`, "ok");
          }
        }
      }
    }
  }

  launchIdleSlots() {
    let launched = 0;
    if (this.type === "packs") {
      const slots = this.getPacksTargetSlots();
      for (const slot of slots) {
        if (this.workers.has(slot.slotKey)) continue;
        if (slot.execMode === "remote" && slot.nodeId) {
          const activeOnNode = [...this.workers.values()].filter((w) => w.nodeId === slot.nodeId).length;
          const maxOnNode = this.state.settings.remotePerHost === 2 ? 2 : 1;
          if (activeOnNode >= maxOnNode) continue;
        }
        const nextItem = this.claimNextPendingItem();
        if (!nextItem) break;
        this.runSlotLoop(slot, nextItem, null);
        launched++;
      }
    } else {
      const slots = this.getVideoTargetSlots();
      for (const slot of slots) {
        if (this.workers.has(slot.slotKey)) continue;
        const activeOnNode = [...this.workers.values()].filter((w) => w.nodeId === slot.nodeId).length;
        const maxOnNode = slot.encoder === "nvenc" ? 1 : (this.state.settings.remotePerHost === 2 ? 2 : 1);
        if (activeOnNode >= maxOnNode) continue;
        const nextItem = this.claimNextPendingItem();
        if (!nextItem) break;
        this.runSlotLoop(slot, nextItem, null);
        launched++;
      }
    }
    return launched;
  }

  async stopNowAndWait() {
    this.queueActive = false;
    this.stoppingGraceful = false;
    if (this.workers.size > 0) {
      this.stoppingImmediate = true;
      for (const w of this.workers.values()) w.abortController.abort();
      for (let i = 0; i < 40 && this.workers.size > 0; i++) {
        await sleep(250);
      }
    }
    this.cleanTmpDir();
  }

  computeStats() {
    const tiers = new Set(this.state.settings.tiers || ["A", "B", "C"]);
    const tierSummary = {
      A: { total: 0, done: 0, skipped: 0, failed: 0, pending: 0, bytes: 0, saved: 0 },
      B: { total: 0, done: 0, skipped: 0, failed: 0, pending: 0, bytes: 0, saved: 0 },
      C: { total: 0, done: 0, skipped: 0, failed: 0, pending: 0, bytes: 0, saved: 0 },
    };
    let totalOrigBytes = 0, totalSavedBytes = 0, totalDone = 0, totalSkipped = 0, totalFailed = 0, totalPending = 0;
    let selectedTotal = 0, selectedFinished = 0, selectedPendingBytes = 0, totalImages = 0;

    for (const it of this.queueItems) {
      const rec = this.getItemRecord(it.id);
      const st = rec.status || "pending";
      totalOrigBytes += it.size || 0;
      if (it.image_count) totalImages += it.image_count;
      if (this.type === "video" && tierSummary[it.tier]) {
        const ts = tierSummary[it.tier];
        ts.total++;
        ts.bytes += it.size;
        if (st === "done") { ts.done++; ts.saved += rec.saved_bytes || 0; }
        else if (st === "skipped") ts.skipped++;
        else if (st === "failed") ts.failed++;
        else ts.pending++;
      }
      if (st === "done") { totalDone++; totalSavedBytes += rec.saved_bytes || 0; }
      else if (st === "skipped") totalSkipped++;
      else if (st === "failed") totalFailed++;
      else totalPending++;

      const inSel = this.type === "packs" || tiers.has(it.tier);
      if (inSel) {
        selectedTotal++;
        if (st === "done" || st === "skipped") selectedFinished++;
        else selectedPendingBytes += it.size || 0;
      }
    }

    return {
      allTotal: this.queueItems.length,
      totalImages,
      totalOrigBytes,
      totalDone,
      totalSkipped,
      totalFailed,
      totalPending,
      totalSavedBytes,
      selectedTotal,
      selectedFinished,
      selectedPendingBytes,
      tiers: this.type === "video" ? tierSummary : null,
    };
  }

  toSummary() {
    const stats = this.computeStats();
    const tmpBytes = getDirSizeBytes(this.getTmpAbs());
    return {
      id: this.id,
      name: this.meta.name,
      type: this.type,
      mode: this.getMode(),
      scanning: this.scanning,
      scanProgress: this.scanProgress,
      queueActive: this.queueActive,
      activeWorkers: this.workers.size,
      srcRel: this.meta.srcRel,
      srcHost: getTaskSrcHostPath(this.meta),
      outSubdir: this.meta.outSubdir,
      outHost: getTaskOutHostPath(this.meta),
      selectedSubpaths: this.meta.selectedSubpaths || null,
      createdAt: this.meta.createdAt,
      archive: this.meta.archive || null,
      tmpBytes,
      stats,
    };
  }

  toDetail() {
    const summary = this.toSummary();
    const itemsOut = this.queueItems.map((it) => {
      const rec = this.getItemRecord(it.id);
      return {
        ...it,
        status: rec.status || "pending",
        out_size: rec.out_size ?? null,
        saved_bytes: rec.saved_bytes ?? null,
        pct_of_orig: rec.pct_of_orig ?? null,
        crf: rec.crf ?? rec.cached_search?.crf ?? null,
        vmaf: rec.vmaf ?? rec.cached_search?.vmaf ?? null,
        encoder: rec.encoder ?? rec.remote?.nodeId ?? null,
        has_cached_search: Boolean(rec.cached_search?.crf),
        compressed_count: rec.compressed_count ?? null,
        copied_count: rec.copied_count ?? null,
        failed_imgs: rec.failed_imgs ?? null,
        elapsed_sec: rec.elapsed_sec ?? null,
        reason: rec.reason ?? null,
        error: rec.error ?? null,
        out_rel_path: rec.out_rel_path ?? null,
      };
    });
    if (this.state.settings.sortOrder === "size_asc") itemsOut.sort((a, b) => a.size - b.size);
    else itemsOut.sort((a, b) => b.size - a.size);

    return {
      ...summary,
      settings: this.state.settings,
      lastError: this.lastError,
      workers: [...this.workers.values()].map((w) => {
        const { abortController, ...pub } = w;
        return pub;
      }),
      logs: this.logs.slice(-140),
      items: itemsOut,
    };
  }
}

// ---------- Migration & Loading ----------

function migrateLegacyV1IfNeeded() {
  const legacyQ = path.join(DATA_DIR, "queue.json");
  const legacyS = path.join(DATA_DIR, "state.json");
  const targetDir = path.join(TASKS_DIR, "batch-01");
  if (!fs.existsSync(targetDir) && fs.existsSync(legacyQ)) {
    fs.mkdirSync(targetDir, { recursive: true });
    writeJsonAtomic(path.join(targetDir, "task.json"), {
      id: "batch-01",
      name: "batch-01 视频压缩",
      type: "video",
      srcRel: process.env.LEGACY_BATCH01_SRC_REL || "",
      selectedSubpaths: null,
      outSubdir: "batch-01",
      createdAt: new Date().toISOString(),
    });
    fs.copyFileSync(legacyQ, path.join(targetDir, "queue.json"));
    if (fs.existsSync(legacyS)) fs.copyFileSync(legacyS, path.join(targetDir, "state.json"));
    const bakDir = path.join(DATA_DIR, "_migrated_v1");
    fs.mkdirSync(bakDir, { recursive: true });
    try { fs.renameSync(legacyQ, path.join(bakDir, "queue.json")); } catch {}
    try { if (fs.existsSync(legacyS)) fs.renameSync(legacyS, path.join(bakDir, "state.json")); } catch {}
    console.log("Migrated legacy batch-01 into /data/tasks/batch-01");
  }
}

function loadAllTasks() {
  migrateLegacyV1IfNeeded();
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  for (const e of fs.readdirSync(TASKS_DIR, { withFileTypes: true })) {
    if (!e.isDirectory() || isIgnoredName(e.name)) continue;
    const d = path.join(TASKS_DIR, e.name);
    if (!fs.existsSync(path.join(d, "task.json"))) continue;
    try {
      const t = new CompressionTask(d);
      tasks.set(t.id, t);
    } catch (err) {
      console.error("Failed to load task", e.name, err.message);
    }
  }
}

function sweepOrphanTmpDirs() {
  let freed = 0;
  let removed = 0;
  if (!fs.existsSync(TMP_ROOT)) return { freed, removed };
  for (const e of fs.readdirSync(TMP_ROOT, { withFileTypes: true })) {
    if (e.isDirectory() && e.name.startsWith("task_")) {
      const tid = e.name.slice(5);
      const t = tasks.get(tid);
      if (!t || t.workers.size === 0) {
        const p = path.join(TMP_ROOT, e.name);
        freed += getDirSizeBytes(p);
        try { fs.rmSync(p, { recursive: true, force: true }); removed++; } catch {}
      }
    } else if (e.isFile() && e.name.startsWith("nas_") && e.name.endsWith(".part")) {
      const anyActiveVideo = [...tasks.values()].some((t) => t.type === "video" && t.workers.size > 0);
      if (!anyActiveVideo) {
        const p = path.join(TMP_ROOT, e.name);
        try { freed += fs.statSync(p).size; fs.rmSync(p, { force: true }); removed++; } catch {}
      }
    }
  }
  return { freed, removed };
}

async function reconcileRemoteContainers(isStartup = false) {
  if (globalState.reconciling || !fs.existsSync(SSH_KEY)) return { reattached: 0, cleaned: 0, lost: 0 };
  globalState.reconciling = true;
  let reattached = 0, cleaned = 0, lost = 0;

  try {
    await pollAllRemoteNodes();
    const discovered = new Map();
    for (const [nodeId, st] of Object.entries(globalState.remoteStatus)) {
      if (!st.ok) continue;
      for (const cname of st.containers || []) {
        const mNew = cname.match(/^shika-nas-enc-([0-9a-f]{4})-([a-z0-9]+)-([0-9a-f]{8})$/);
        const mOld = cname.match(/^shika-nas-enc-([a-z0-9]+)-([0-9a-f]{8})$/);
        if (mNew) discovered.set(cname, { kind: "video", nodeId, taskHash: mNew[1], shortId: mNew[3] });
        else if (mOld) discovered.set(cname, { kind: "video", nodeId, taskHash: null, shortId: mOld[2] });
      }
      for (const cname of st.imgContainers || []) {
        const mImg = cname.match(/^shika-nas-img-([0-9a-f]{4})-([a-z0-9]+)-([0-9a-f]{8})$/);
        if (mImg) discovered.set(cname, { kind: "packs", nodeId, taskHash: mImg[1], shortId: mImg[3] });
      }
    }

    for (const [cname, info] of discovered.entries()) {
      const alreadyTracked = [...tasks.values()].some((t) => [...t.workers.values()].some((w) => w.cname === cname));
      if (alreadyTracked) continue;

      const node = REMOTE_NODES[info.nodeId];
      let meta = null;
      try {
        const mr = await sshExec(SSH_KEY, node, `${node.dockerCmd} exec ${cname} cat /work/meta.json 2>/dev/null || true`, 10000);
        if (mr.stdout.trim()) meta = JSON.parse(mr.stdout.trim());
      } catch {}

      let task = meta?.taskId ? tasks.get(meta.taskId) : null;
      if (!task && info.taskHash) {
        task = [...tasks.values()].find((t) => t.type === info.kind && t.taskHash === info.taskHash) || null;
      }
      if (!task) {
        task = [...tasks.values()].find((t) => t.type === info.kind && t.queueByShortId.has(info.shortId)) || null;
      }
      if (!task) continue;

      const item = (meta?.id && task.queueById.get(meta.id)) || task.queueByShortId.get(info.shortId);
      if (!item) continue;

      const rec = task.getItemRecord(item.id);
      if (rec.status === "done" || rec.status === "skipped") {
        await destroyRemoteContainer(SSH_KEY, node, cname);
        cleaned++;
        task.pushLog(`🧹 发现已完成条目的残留容器 ${cname}，已自动销毁`);
        continue;
      }

      const reattachInfo = {
        cname,
        origSize: meta?.origSize || rec.remote?.origSize || item.size,
        startedAt: meta?.startedAt || rec.remote?.startedAt || new Date().toISOString(),
      };

      if (info.kind === "packs") {
        const slot = { slotKey: `reattach_${cname}`, execMode: "remote", nodeId: node.id, label: `${node.label} 图包容器` };
        task.state.items[item.id] = {
          status: "running",
          started_at: reattachInfo.startedAt,
          remote: { kind: "pack", nodeId: node.id, cname, origSize: reattachInfo.origSize, startedAt: reattachInfo.startedAt },
        };
        task.saveState();
        task.runSlotLoop(slot, item, reattachInfo);
      } else {
        const enc = meta?.encoder || rec.remote?.encoder || "x265";
        const slot = { slotKey: `reattach_${cname}`, encoder: enc, nodeId: node.id, label: `${node.label} ${enc === "nvenc" ? "GPU" : "CPU"}` };
        task.state.items[item.id] = {
          status: "running",
          started_at: reattachInfo.startedAt,
          remote: { nodeId: node.id, cname, encoder: enc, origSize: reattachInfo.origSize, startedAt: reattachInfo.startedAt },
          ...(rec.cached_search ? { cached_search: rec.cached_search } : {}),
        };
        task.saveState();
        task.runSlotLoop(slot, item, reattachInfo);
      }
      reattached++;
    }

    for (const task of tasks.values()) {
      for (const [id, rec] of Object.entries(task.state.items)) {
        if (rec.status === "running" && rec.remote) {
          const nodeSt = globalState.remoteStatus[rec.remote.nodeId];
          if (!task.isItemActive(id) && nodeSt && nodeSt.ok && !discovered.has(rec.remote.cname)) {
            task.state.items[id] = rec.cached_search ? { status: "pending", cached_search: rec.cached_search } : { status: "pending" };
            task.saveState();
            lost++;
          }
        }
      }
    }
    return { reattached, cleaned, lost };
  } finally {
    globalState.reconciling = false;
  }
}

// ---------- NAS Directory Browser ----------

function browseNasDir(relParam) {
  const { norm, abs } = resolveNasPath(relParam || "");
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error("目录不存在或不可访问");
  }

  const dirs = [];
  let directVideos = 0;
  let directImages = 0;
  let directFiles = 0;

  const ents = fs.readdirSync(abs, { withFileTypes: true });
  for (const e of ents) {
    if (isIgnoredName(e.name)) continue;
    const childAbs = path.join(abs, e.name);
    if (e.isDirectory()) {
      let readable = true;
      let subCount = 0;
      try {
        subCount = fs.readdirSync(childAbs).filter((n) => !isIgnoredName(n)).length;
      } catch {
        readable = false;
      }
      if (!readable) continue;
      dirs.push({
        name: e.name,
        rel: norm ? `${norm}/${e.name}` : e.name,
        childCount: subCount,
      });
    } else if (e.isFile()) {
      directFiles++;
      const ext = path.extname(e.name).toLowerCase();
      if (VIDEO_EXTS.has(ext)) directVideos++;
      else if (IMAGE_EXTS.has(ext)) directImages++;
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  const parentRel = norm ? (norm.includes("/") ? norm.slice(0, norm.lastIndexOf("/")) : "") : null;

  const shortcutCandidates = [
    INBOX_PACKS_REL ? { label: `待筛选图包 (${INBOX_PACKS_REL})`, rel: INBOX_PACKS_REL } : null,
    INBOX_VIDEO_REL ? { label: `待筛选视频 (${INBOX_VIDEO_REL})`, rel: INBOX_VIDEO_REL } : null,
    COMPRESS_WORK_REL ? { label: `待压批次 (${COMPRESS_WORK_REL})`, rel: COMPRESS_WORK_REL } : null,
    ARCHIVE_ROOT_REL ? { label: ARCHIVE_ROOT_REL, rel: ARCHIVE_ROOT_REL } : null,
    TEMP_DOWNLOAD_REL ? { label: TEMP_DOWNLOAD_REL, rel: TEMP_DOWNLOAD_REL } : null,
  ].filter(Boolean).filter((sc) => {
    try { return fs.existsSync(resolveNasPath(sc.rel).abs); } catch { return false; }
  });

  return {
    rel: norm,
    hostPath: norm ? `${NAS_HOST_PREFIX}/${norm}` : NAS_HOST_PREFIX,
    parentRel,
    shortcuts: shortcutCandidates,
    dirs,
    stats: { dirCount: dirs.length, directVideos, directImages, directFiles },
  };
}

// ---------- Shika HTTP API Integration (no direct SQLite access) ----------

function readShikaAuth() {
  try {
    if (!fs.existsSync(SHIKA_AUTH_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(SHIKA_AUTH_FILE, "utf8"));
    if (!raw?.access_token) return null;
    if (raw.expires_at && raw.expires_at * 1000 <= Date.now()) return null;
    return raw;
  } catch {
    return null;
  }
}

function saveShikaAuth(data) {
  fs.mkdirSync(path.dirname(SHIKA_AUTH_FILE), { recursive: true });
  const tmp = `${SHIKA_AUTH_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({
    access_token: data.access_token,
    expires_at: data.expires_at || null,
    saved_at: new Date().toISOString(),
  }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, SHIKA_AUTH_FILE);
  try { fs.chmodSync(SHIKA_AUTH_FILE, 0o600); } catch {}
}

async function shikaFetch(apiPath, opts = {}) {
  if (!SHIKA_API_URL) throw new Error("未配置 SHIKA_API_URL");
  const auth = opts.skipAuth ? null : readShikaAuth();
  if (!opts.skipAuth && !auth?.access_token) {
    const err = new Error("尚未连接 Shika 主服务口令");
    err.status = 401;
    throw err;
  }
  const headers = { ...(opts.headers || {}) };
  if (auth?.access_token) headers.Authorization = `Bearer ${auth.access_token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${SHIKA_API_URL}${apiPath}`, {
    method: opts.method || "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeoutMs || 30000),
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const detail = json?.detail || json?.error?.message || json?.message || text.slice(0, 200) || `HTTP ${res.status}`;
    const err = new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
    err.status = res.status;
    throw err;
  }
  return json;
}

async function getShikaStatus() {
  if (!SHIKA_API_URL) return { configured: false, authenticated: false, serverUrl: null };
  const auth = readShikaAuth();
  if (!auth?.access_token) return { configured: true, authenticated: false, serverUrl: SHIKA_API_URL };
  try {
    const info = await shikaFetch("/api/v1/info", { timeoutMs: 5000 });
    return { configured: true, authenticated: true, serverUrl: SHIKA_API_URL, version: info?.version || null };
  } catch (err) {
    if (err.status === 401) {
      return { configured: true, authenticated: false, serverUrl: SHIKA_API_URL, expired: true };
    }
    return { configured: true, authenticated: false, serverUrl: SHIKA_API_URL, error: err.message };
  }
}

async function shikaListPaginated(endpointBase) {
  const all = [];
  let offset = 0;
  const limit = 200;
  while (true) {
    const sep = endpointBase.includes("?") ? "&" : "?";
    const page = await shikaFetch(`${endpointBase}${sep}offset=${offset}&limit=${limit}`);
    const items = page?.items || [];
    all.push(...items);
    if (!items.length || all.length >= (page?.total ?? all.length)) break;
    offset += items.length;
  }
  return all;
}

function normalizeContainerRel(fullPath, prefix) {
  const normFull = String(fullPath || "").replace(/\\/g, "/");
  const normPref = String(prefix || "").replace(/\/+$/, "");
  if (normPref && normFull.startsWith(normPref + "/")) return normFull.slice(normPref.length + 1);
  return normFull.replace(/^\/+/, "");
}

function isSubdirOf(childPath, parentPath) {
  if (!parentPath) return false;
  const c = path.resolve(childPath);
  const p = path.resolve(parentPath);
  return c === p || c.startsWith(p + path.sep);
}

function copyFileVerified(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const srcSize = fs.statSync(src).size;
  const tmp = `${dst}.shika_part`;
  try { fs.rmSync(tmp, { force: true }); } catch {}
  fs.copyFileSync(src, tmp);
  const dstSize = fs.statSync(tmp).size;
  if (dstSize !== srcSize) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw new Error(`复制校验大小不符: ${path.basename(src)} (${srcSize} vs ${dstSize})`);
  }
  fs.renameSync(tmp, dst);
}

function moveFileSafe(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.renameSync(src, dst);
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
    copyFileVerified(src, dst);
    fs.rmSync(src, { force: true });
  }
}

function copyDirVerified(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (isIgnoredName(ent.name)) continue;
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) copyDirVerified(s, d);
    else if (ent.isFile()) copyFileVerified(s, d);
  }
}

function moveDirSafe(srcDir, dstDir) {
  fs.mkdirSync(path.dirname(dstDir), { recursive: true });
  try {
    fs.renameSync(srcDir, dstDir);
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
    copyDirVerified(srcDir, dstDir);
    fs.rmSync(srcDir, { recursive: true, force: true });
  }
}

function countDirFilesAndBytes(dir) {
  let files = 0;
  let bytes = 0;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (isIgnoredName(ent.name)) continue;
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) {
        files++;
        bytes += fs.statSync(p).size;
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

function resolveUniqueFilePath(targetPath) {
  if (!fs.existsSync(targetPath)) return targetPath;
  const dir = path.dirname(targetPath);
  const ext = path.extname(targetPath);
  const base = path.basename(targetPath, ext);
  for (let i = 1; i < 1000; i++) {
    const candidate = path.join(dir, `${base}_${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`重名次数过多: ${targetPath}`);
}

function formatPackTargetName(origName, fileCount, totalBytes) {
  const mib = Math.floor(totalBytes / (1024 * 1024));
  const stripped = String(origName || "pack").replace(/\s*\[\d+P(?:[\d]+V)?-[\d.]+(?:MB|MiB|GB|GiB)\]$/i, "").trim();
  const base = stripped || "pack";
  return { base, suffix: `[${fileCount}P-${mib}MB]`, full: `${base} [${fileCount}P-${mib}MB]` };
}

function resolveUniquePackDir(parentDir, origName, fileCount, totalBytes) {
  const { base, suffix, full } = formatPackTargetName(origName, fileCount, totalBytes);
  let candidate = path.join(parentDir, full);
  if (!fs.existsSync(candidate)) return { name: full, abs: candidate };
  for (let i = 1; i < 1000; i++) {
    const name = `${base}_${i} ${suffix}`;
    candidate = path.join(parentDir, name);
    if (!fs.existsSync(candidate)) return { name, abs: candidate };
  }
  throw new Error(`图包重名次数过多: ${origName}`);
}

async function fetchInboxTagMapForTask(task) {
  const map = new Map();
  const addTags = (key, names) => {
    if (!key || !Array.isArray(names) || !names.length) return;
    const set = map.get(key) || new Set();
    for (const n of names) {
      const s = String(n || "").trim();
      if (s) set.add(s);
    }
    map.set(key, set);
  };

  // Merge user/agent-supplied tagManifest first
  const tm = task.meta.tagManifest || {};
  for (const [k, vals] of Object.entries(tm)) {
    addTags(k.replace(/\\/g, "/").replace(/^\/+/, ""), vals);
  }

  // Merge existing inbox tags from Shika API if configured & authenticated
  if (!SHIKA_API_URL || !readShikaAuth()) return map;
  try {
    if (task.type === "video") {
      const tags = await shikaListPaginated("/api/v1/tags?zone=inbox");
      const tagById = new Map(tags.map((t) => [t.id, t.name]));
      const vids = await shikaListPaginated("/api/v1/videos?zone=inbox");
      for (const v of vids) {
        const names = (v.tag_ids || []).map((id) => tagById.get(id)).filter(Boolean);
        if (!names.length) continue;
        const relFromInbox = normalizeContainerRel(v.path, SHIKA_INBOX_VIDEO_CONTAINER_PREFIX);
        addTags(relFromInbox, names);
        addTags(path.posix.basename(relFromInbox), names);
      }
    } else {
      const packs = await shikaListPaginated("/api/v1/packs?zone=inbox");
      for (const pk of packs) {
        const names = Object.values(pk.tag_names || {}).filter(Boolean);
        if (!names.length) continue;
        const relFromInbox = normalizeContainerRel(pk.path, SHIKA_INBOX_PACKS_CONTAINER_PREFIX);
        addTags(relFromInbox, names);
        addTags(path.posix.basename(relFromInbox), names);
      }
    }
  } catch (err) {
    task.pushLog(`读取待筛选区已有标签失败（不影响文件入库）：${err.message}`, "warn");
  }
  return map;
}

async function waitForShikaScan(scanTaskId, timeoutMs, pushLog) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await shikaFetch(`/api/v1/tasks/${encodeURIComponent(scanTaskId)}`, { timeoutMs: 15000 });
    if (st?.status === "completed") return { ok: true, status: st.status };
    if (st?.status === "failed" || st?.status === "interrupted") {
      return { ok: false, status: st.status, error: st.error || st.status };
    }
    await sleep(4000);
  }
  pushLog(`等待 Shika 扫描超时（task ${scanTaskId} 仍在后台进行，稍后可点「同步标签」）`, "warn");
  return { ok: false, status: "timeout" };
}

async function applyTagsFromManifest(task, manifest) {
  if (!SHIKA_API_URL || !readShikaAuth()) {
    return { state: "skipped_no_auth", matched: 0, missed: 0, tagsAdded: 0 };
  }
  const taggedItems = (manifest.items || []).filter((it) => Array.isArray(it.tags) && it.tags.length > 0);
  if (!taggedItems.length) {
    return { state: "done", matched: 0, missed: 0, tagsAdded: 0 };
  }

  const isVideo = task.type === "video";
  const tagListPath = isVideo ? "/api/v1/tags" : "/api/v1/pack-tags";
  const tagCreatePath = isVideo ? "/api/v1/tags" : "/api/v1/pack-tags";
  const linkPatchPath = isVideo ? "/api/v1/video-tags" : "/api/v1/pack-tag-links";
  const mediaListPath = isVideo ? "/api/v1/videos?zone=library" : "/api/v1/packs?zone=library";
  const idField = isVideo ? "video_ids" : "pack_ids";

  const existingTags = await shikaListPaginated(tagListPath);
  const tagIdByName = new Map(existingTags.map((t) => [t.name, t.id]));

  const ensureTagId = async (name) => {
    if (tagIdByName.has(name)) return tagIdByName.get(name);
    const created = await shikaFetch(tagCreatePath, {
      method: "POST",
      body: { name, request_id: `comp-tag-${crypto.randomUUID()}` },
    });
    tagIdByName.set(name, created.id);
    return created.id;
  };

  const libItems = await shikaListPaginated(mediaListPath);
  const idByPath = new Map(libItems.map((x) => [String(x.path || "").replace(/\\/g, "/"), x.id]));

  let matched = 0;
  let missed = 0;
  let tagsAdded = 0;
  for (const it of taggedItems) {
    const mediaId = idByPath.get(it.containerPath);
    if (!mediaId) {
      missed++;
      continue;
    }
    matched++;
    const tagIds = [];
    for (const tn of it.tags) {
      tagIds.push(await ensureTagId(tn));
    }
    if (tagIds.length) {
      await shikaFetch(linkPatchPath, {
        method: "PATCH",
        body: { [idField]: [mediaId], tag_ids: tagIds, mode: "add", request_id: `comp-link-${crypto.randomUUID()}` },
      });
      tagsAdded += tagIds.length;
    }
  }
  const state = missed === 0 ? "done" : matched > 0 ? "partial" : "pending_scan";
  return { state, matched, missed, tagsAdded, updatedAt: new Date().toISOString() };
}

async function archiveTaskToLibrary(task, opts = {}) {
  if (task.workers.size > 0 || task.queueActive) {
    const err = new Error("任务仍在运行中，请先停止后再入库");
    err.status = 409;
    throw err;
  }
  if (task.meta.archive?.state === "archived") {
    const err = new Error("该任务已入库，如需补标签请点击「同步标签」");
    err.status = 409;
    throw err;
  }
  const stats = task.computeStats();
  if (stats.totalFailed > 0 && !opts.allowPartial) {
    const err = new Error(`仍有 ${stats.totalFailed} 个失败项未处理；如确认只入库已完成项请勾选允许部分入库`);
    err.status = 409;
    throw err;
  }
  const libDir = task.type === "video" ? LIB_VIDEO_DIR : LIB_PACKS_DIR;
  if (!libDir || !fs.existsSync(libDir)) {
    const err = new Error(`未挂载正式${task.type === "video" ? "视频" : "图包"}库目录（请检查 LIB_${task.type === "video" ? "VIDEO" : "PACKS"}_DIR）`);
    err.status = 400;
    throw err;
  }
  const containerPrefix = task.type === "video" ? SHIKA_VIDEO_CONTAINER_PREFIX : SHIKA_PACKS_CONTAINER_PREFIX;
  const cleanupDir = path.join(PENDING_CLEANUP_ROOT, task.id);
  const cleanupHost = `${PENDING_CLEANUP_HOST}/${task.id}`;
  const inboxTagMap = await fetchInboxTagMapForTask(task);
  const srcRootAbs = task.getSrcAbs();
  const outRootAbs = task.getOutAbs();
  const manifestItems = [];
  let archivedCount = 0;
  let skippedArchived = 0;

  for (const it of task.queueItems) {
    const rec = task.getItemRecord(it.id);
    if (rec.status !== "done" && rec.status !== "skipped") continue;

    if (task.type === "video") {
      const srcPath = path.join(srcRootAbs, ...it.rel_path.split("/"));
      const outRel = rec.out_rel_path || task.getVideoOutputRelPath(it);
      const compPath = path.join(outRootAbs, ...outRel.split("/"));
      const relTarget = rec.status === "done" ? outRel : it.rel_path;
      const desiredTarget = path.join(libDir, ...relTarget.split("/"));
      const finalTarget = resolveUniqueFilePath(desiredTarget);
      const relFromLib = path.relative(libDir, finalTarget).replace(/\\/g, "/");
      const containerPath = `${containerPrefix}/${relFromLib}`;

      const tagSet = new Set();
      for (const key of [it.rel_path, path.posix.basename(it.rel_path), rec.out_rel_path].filter(Boolean)) {
        const s = inboxTagMap.get(key);
        if (s) s.forEach((n) => tagSet.add(n));
      }
      // Also match suffix if source was a subfolder inside inbox
      const srcHostRel = path.posix.join(task.meta.srcRel || "", it.rel_path);
      for (const [k, s] of inboxTagMap.entries()) {
        if (srcHostRel.endsWith("/" + k) || srcHostRel === k) s.forEach((n) => tagSet.add(n));
      }

      if (rec.status === "done") {
        if (!fs.existsSync(compPath)) {
          throw new Error(`找不到压缩成品文件: ${outRel}`);
        }
        const compSize = fs.statSync(compPath).size;
        moveFileSafe(compPath, finalTarget);
        if (fs.statSync(finalTarget).size !== compSize) throw new Error(`入库校验失败: ${relFromLib}`);
        if (fs.existsSync(srcPath)) {
          moveFileSafe(srcPath, path.join(cleanupDir, ...it.rel_path.split("/")));
        }
        archivedCount++;
      } else {
        if (!fs.existsSync(srcPath)) {
          throw new Error(`找不到待原样入库源文件: ${it.rel_path}`);
        }
        copyFileVerified(srcPath, finalTarget);
        moveFileSafe(srcPath, path.join(cleanupDir, ...it.rel_path.split("/")));
        skippedArchived++;
      }
      manifestItems.push({
        id: it.id,
        status: rec.status,
        relPath: it.rel_path,
        libRelPath: relFromLib,
        containerPath,
        bytes: fs.statSync(finalTarget).size,
        tags: [...tagSet],
      });
    } else {
      const packSrcDir = it.rel_path ? path.join(srcRootAbs, ...it.rel_path.split("/")) : srcRootAbs;
      const packOutDir = it.rel_path ? path.join(outRootAbs, ...it.rel_path.split("/")) : outRootAbs;
      const workDir = rec.status === "done" ? packOutDir : packSrcDir;
      if (!fs.existsSync(workDir)) {
        throw new Error(`找不到图包目录: ${it.rel_path || it.name}`);
      }
      const { files, bytes } = countDirFilesAndBytes(workDir);
      const { name: targetName, abs: finalDir } = resolveUniquePackDir(libDir, path.basename(it.name || it.rel_path || "pack"), files, bytes);
      const containerPath = `${containerPrefix}/${targetName}`;

      const tagSet = new Set();
      for (const key of [it.rel_path, it.name, path.posix.basename(it.rel_path || it.name || "")].filter(Boolean)) {
        const s = inboxTagMap.get(key);
        if (s) s.forEach((n) => tagSet.add(n));
      }

      if (rec.status === "done") {
        moveDirSafe(packOutDir, finalDir);
        if (fs.existsSync(packSrcDir) && packSrcDir !== srcRootAbs) {
          moveDirSafe(packSrcDir, path.join(cleanupDir, ...String(it.rel_path || it.name).split("/")));
        }
        archivedCount++;
      } else {
        copyDirVerified(packSrcDir, finalDir);
        if (packSrcDir !== srcRootAbs) {
          moveDirSafe(packSrcDir, path.join(cleanupDir, ...String(it.rel_path || it.name).split("/")));
        }
        skippedArchived++;
      }
      manifestItems.push({
        id: it.id,
        status: rec.status,
        relPath: it.rel_path || it.name,
        libFolder: targetName,
        containerPath,
        files,
        bytes,
        tags: [...tagSet],
      });
    }
  }

  const cleanupBytes = fs.existsSync(cleanupDir) ? getDirSizeBytes(cleanupDir) : 0;
  const manifest = {
    taskId: task.id,
    type: task.type,
    archivedAt: new Date().toISOString(),
    archivedCount,
    skippedArchived,
    pendingCleanupDir: fs.existsSync(cleanupDir) ? cleanupDir : null,
    pendingCleanupHost: fs.existsSync(cleanupDir) ? cleanupHost : null,
    pendingCleanupBytes: cleanupBytes,
    items: manifestItems,
  };
  writeJsonAtomic(path.join(task.dir, "archive-manifest.json"), manifest);

  let tagSync = { state: "skipped_no_auth", matched: 0, missed: 0, tagsAdded: 0 };
  if (SHIKA_API_URL && readShikaAuth()) {
    try {
      const rootId = task.type === "video" ? "main" : "cos-packs";
      const scanResp = await shikaFetch("/api/v1/scans", { method: "POST", body: { root_id: rootId } });
      const scanId = scanResp?.id || scanResp?.task_id;
      task.pushLog(`已触发 Shika 扫描 (${rootId}, task ${scanId || "?"})`);
      if (scanId) {
        const timeoutMs = task.type === "video" ? 10 * 60 * 1000 : 15 * 60 * 1000;
        const done = await waitForShikaScan(scanId, timeoutMs, (m, l) => task.pushLog(m, l));
        if (done.ok) {
          tagSync = await applyTagsFromManifest(task, manifest);
          task.pushLog(`标签同步完成：匹配 ${tagSync.matched}、漏匹配 ${tagSync.missed}、新增关联 ${tagSync.tagsAdded}`, tagSync.missed ? "warn" : "ok");
        } else {
          tagSync = { state: "pending_scan", scanId, error: done.error || done.status, matched: 0, missed: 0, tagsAdded: 0 };
        }
      }
    } catch (err) {
      tagSync = { state: "error", error: err.message, matched: 0, missed: 0, tagsAdded: 0 };
      task.pushLog(`触发扫描/同步标签失败：${err.message}`, "warn");
    }
  }

  task.meta.archive = {
    state: "archived",
    archivedAt: manifest.archivedAt,
    archivedCount,
    skippedArchived,
    pendingCleanupHost: manifest.pendingCleanupHost,
    pendingCleanupBytes: cleanupBytes,
    cleanedAt: null,
    freedBytes: 0,
    tagSync,
  };
  writeJsonAtomic(task.metaFile, task.meta);
  task.pushLog(`✓ 已入库完成：压缩成品 ${archivedCount}、原样入库 ${skippedArchived}；原片已移入待清理区 (${(cleanupBytes / 1024 / 1024).toFixed(1)} MB)`, "ok");
  return task.meta.archive;
}

// ---------- HTTP Helpers & Routes ----------

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 2 * 1024 * 1024) reject(new Error("Payload too large"));
    });
    req.on("end", () => {
      if (!data.trim()) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function buildOverview() {
  const list = [...tasks.values()]
    .map((t) => t.toSummary())
    .sort((a, b) => {
      if (a.activeWorkers !== b.activeWorkers) return b.activeWorkers - a.activeWorkers;
      return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
    });
  const otherActiveCount = Object.values(globalState.remoteStatus).reduce((sum, s) => sum + (s.otherContainers?.length || 0), 0);
  const totalTmpBytes = getDirSizeBytes(TMP_ROOT);
  return {
    edition: "shika-compressor-1.0.4",
    storageOk: globalState.storageOk,
    remoteStatus: globalState.remoteStatus,
    nodes: Object.values(REMOTE_NODES).map((n) => ({ id: n.id, label: n.label, hasGpu: n.hasGpu, gpuLabel: n.gpuLabel || "GPU" })),
    otherActiveCount,
    totalTmpBytes,
    outRoots: { video: OUT_VIDEO_HOST, packs: OUT_PACKS_HOST, pendingCleanup: PENDING_CLEANUP_HOST },
    archiveConfigured: Boolean(LIB_VIDEO_DIR || LIB_PACKS_DIR),
    shikaConfigured: Boolean(SHIKA_API_URL),
    shortcuts: {
      inboxPacks: INBOX_PACKS_REL || "",
      inboxVideos: INBOX_VIDEO_REL || "",
      compressWork: COMPRESS_WORK_REL || "",
    },
    tasks: list,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `${PROTO}://localhost:${PORT}`);
  const p = url.pathname;

  try {
    if (req.method === "GET" && p === "/api/health") {
      const activeWorkers = [...tasks.values()].reduce((s, t) => s + t.workers.size, 0);
      return sendJson(res, 200, { ok: true, edition: "shika-compressor-1.0.4", storageOk: globalState.storageOk, taskCount: tasks.size, activeWorkers });
    }
    if (req.method === "GET" && p === "/api/shika/status") {
      return sendJson(res, 200, await getShikaStatus());
    }
    if (req.method === "POST" && p === "/api/shika/auth") {
      if (!SHIKA_API_URL) return sendJson(res, 400, { error: "未配置 SHIKA_API_URL" });
      const body = await readJsonBody(req);
      const passphrase = String(body.passphrase || "");
      if (!passphrase) return sendJson(res, 400, { error: "请输入 Shika 口令" });
      try {
        const resp = await shikaFetch("/api/v1/auth/login", { method: "POST", body: { passphrase }, skipAuth: true, timeoutMs: 10000 });
        saveShikaAuth(resp);
        return sendJson(res, 200, { ok: true, authenticated: true });
      } catch (err) {
        return sendJson(res, err.status === 401 ? 401 : 502, { error: err.message });
      }
    }
    if (req.method === "GET" && p === "/api/overview") {
      return sendJson(res, 200, buildOverview());
    }
    if (req.method === "GET" && p === "/api/browse") {
      const rel = url.searchParams.get("rel") || "";
      return sendJson(res, 200, browseNasDir(rel));
    }
    if (req.method === "POST" && p === "/api/reconcile") {
      const r = await reconcileRemoteContainers(false);
      return sendJson(res, 200, { ok: true, ...r });
    }
    if (req.method === "POST" && p === "/api/cleanup-tmp") {
      const r = sweepOrphanTmpDirs();
      return sendJson(res, 200, { ok: true, ...r });
    }

    // Create new compression task
    if (req.method === "POST" && p === "/api/tasks") {
      const body = await readJsonBody(req);
      const type = body.type === "packs" ? "packs" : "video";
      const { norm: srcRel, abs: srcAbs } = resolveNasPath(body.srcRel || "");
      if (!fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isDirectory()) {
        return sendJson(res, 400, { error: "所选源目录不存在或不可访问" });
      }
      const selectedSubpaths = Array.isArray(body.selectedSubpaths) && body.selectedSubpaths.length > 0
        ? body.selectedSubpaths.map((s) => normalizeRelPath(s)).filter(Boolean)
        : null;

      const defaultLeaf = srcRel ? path.posix.basename(srcRel) : "nas-root";
      const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const name = String(body.name || `${defaultLeaf} ${type === "packs" ? "图包压缩" : "视频压缩"}`).trim().slice(0, 80);
      const outSubdir = sanitizeSlug(body.outSubdir || `${defaultLeaf}-${dateTag}`, `${type}-${dateTag}`);
      const id = `${type === "packs" ? "pack" : "vid"}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;

      const taskDir = path.join(TASKS_DIR, id);
      fs.mkdirSync(taskDir, { recursive: true });
      const meta = {
        id,
        name,
        type,
        srcRel,
        selectedSubpaths,
        outSubdir,
        tagManifest: body.tagManifest && typeof body.tagManifest === "object" ? body.tagManifest : null,
        createdAt: new Date().toISOString(),
      };
      writeJsonAtomic(path.join(taskDir, "task.json"), meta);
      writeJsonAtomic(path.join(taskDir, "queue.json"), { scanned_at: null, items: [] });

      const initSettings = type === "packs"
        ? { ...DEFAULT_PACKS_SETTINGS, ...(body.settings || {}) }
        : { ...DEFAULT_VIDEO_SETTINGS, ...(body.settings || {}) };
      writeJsonAtomic(path.join(taskDir, "state.json"), { settings: initSettings, items: {}, updated_at: new Date().toISOString() });

      const task = new CompressionTask(taskDir);
      tasks.set(id, task);
      task.pushLog(`已创建${type === "packs" ? "图包" : "视频"}压缩任务：源 ${getTaskSrcHostPath(meta)}（只读） → 输出 ${getTaskOutHostPath(meta)}`);

      if (type === "packs") {
        await task.rescanSource();
      } else {
        // Video ffprobe scan runs asynchronously so UI immediately receives the created task
        task.rescanSource().catch((err) => {
          task.lastError = err.message;
          task.pushLog(`扫描失败: ${err.message}`, "error");
        });
      }
      return sendJson(res, 200, { ok: true, task: task.toSummary() });
    }

    // Per-task routes: /api/tasks/:id[/action]
    const mTask = p.match(/^\/api\/tasks\/([^/]+)(?:\/([^/]+))?$/);
    if (mTask) {
      const taskId = decodeURIComponent(mTask[1]);
      const action = mTask[2] || "";
      const task = tasks.get(taskId);
      if (!task) return sendJson(res, 404, { error: "任务不存在或已被清理" });

      if (req.method === "GET" && !action) {
        return sendJson(res, 200, task.toDetail());
      }

      if (req.method === "DELETE" && !action) {
        const body = await readJsonBody(req).catch(() => ({}));
        const deleteOutput = Boolean(body.deleteOutput);
        task.deleted = true;
        await task.stopNowAndWait();
        // Destroy any remote containers still referenced in state.json
        if (task.type === "video" || task.type === "packs") {
          for (const rec of Object.values(task.state.items || {})) {
            if (rec?.remote?.nodeId && rec?.remote?.cname && REMOTE_NODES[rec.remote.nodeId]) {
              await destroyRemoteContainer(SSH_KEY, REMOTE_NODES[rec.remote.nodeId], rec.remote.cname);
            }
          }
        }
        const tmpDir = task.getTmpAbs();
        const outDir = task.getOutAbs();
        const outHost = getTaskOutHostPath(task.meta);
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        try { fs.rmSync(task.dir, { recursive: true, force: true }); } catch {}
        if (deleteOutput) {
          const safeBase = task.type === "packs" ? path.resolve(OUT_PACKS_ROOT) : path.resolve(OUT_VIDEO_ROOT);
          const resolvedOut = path.resolve(outDir);
          if (resolvedOut !== safeBase && resolvedOut.startsWith(safeBase + path.sep)) {
            try { fs.rmSync(resolvedOut, { recursive: true, force: true }); } catch {}
          }
        }
        tasks.delete(taskId);
        return sendJson(res, 200, { ok: true, deletedTaskId: taskId, outputDeleted: deleteOutput, outHost });
      }

      if (req.method === "POST" && action === "settings") {
        if (task.queueActive) return sendJson(res, 409, { error: "任务运行中无法修改参数，请先停止" });
        const body = await readJsonBody(req);
        task.applySettingsPatch(body);
        return sendJson(res, 200, { ok: true, settings: task.state.settings });
      }

      if (req.method === "POST" && action === "rescan") {
        const r = await task.rescanSource();
        return sendJson(res, 200, { ok: true, ...r });
      }

      if (req.method === "POST" && action === "scan-existing") {
        const r = await task.scanExistingVideoOutputs();
        return sendJson(res, 200, { ok: true, ...r });
      }

      if (req.method === "POST" && action === "start") {
        if (task.scanning) return sendJson(res, 409, { error: "任务正在扫描源目录，请稍候" });
        if (task.queueActive) return sendJson(res, 409, { error: "该任务已经在运行中" });
        const body = await readJsonBody(req);
        task.applySettingsPatch(body);
        if (!checkStorageAccess()) return sendJson(res, 503, { error: "NAS 存储目录不可访问" });

        if (task.type === "packs" && task.state.settings.target && task.state.settings.target !== "local_vips") {
          if (!fs.existsSync(SSH_KEY)) return sendJson(res, 500, { error: `找不到 SSH 密钥: ${SSH_KEY}` });
        }
        if (task.type === "video") {
          if (!fs.existsSync(SSH_KEY)) return sendJson(res, 500, { error: `找不到 SSH 密钥: ${SSH_KEY}` });
          await pollAllRemoteNodes();
          const otherCnt = Object.values(globalState.remoteStatus).reduce((sum, s) => sum + (s.otherContainers?.length || 0), 0);
          if (otherCnt > 0 && !body.forceIgnoreWindows) {
            return sendJson(res, 409, {
              code: "WINDOWS_ACTIVE",
              error: `检测到 Windows 端当前有 ${otherCnt} 个编码容器正在运行！建议等 Windows 端停下并点「核对已有成品」后再启动 NAS 视频任务，避免重复压同一批视频。`,
            });
          }
          const slots = task.getVideoTargetSlots();
          if (!slots.length) return sendJson(res, 400, { error: "当前目标节点未配置或不可用" });
          const gpuSlot = slots.find((s) => s.encoder === "nvenc");
          if (gpuSlot) {
            const g = globalState.remoteStatus[gpuSlot.nodeId];
            if (!g || !g.ok) return sendJson(res, 503, { error: `无法连接到 ${gpuSlot.label} 服务器` });
            if (g.gpuApps && g.gpuApps > 0) {
              return sendJson(res, 409, { error: `${gpuSlot.label} 显卡当前有 ${g.gpuApps} 个实验进程占用（${g.gpuMemUsed}/${g.gpuMemTotal} MiB），已拦截 GPU 模式！` });
            }
          }
        }

        if (!task.claimNextPendingItem() && task.workers.size === 0) {
          return sendJson(res, 400, { error: "当前没有待处理项（请先检查档位勾选或重置失败/跳过项）" });
        }

        task.lastError = null;
        task.stoppingGraceful = false;
        task.stoppingImmediate = false;
        task.queueActive = true;
        const launched = task.launchIdleSlots();
        task.pushLog(`▶ 启动任务（新启动 ${launched} 个工作流，源目录严格只读，临时文件与原目录完全隔离）`);
        return sendJson(res, 200, { ok: true, launched });
      }

      if (req.method === "POST" && action === "stop-graceful") {
        task.queueActive = false;
        if (task.workers.size > 0) {
          task.stoppingGraceful = true;
          task.pushLog("⏸ 收到停止请求：当前活跃项处理完并清理临时文件后自动停机...", "warn");
        }
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "POST" && action === "stop-now") {
        task.queueActive = false;
        task.stoppingGraceful = false;
        if (task.workers.size === 0) {
          task.cleanTmpDir();
          return sendJson(res, 200, { ok: true });
        }
        task.stoppingImmediate = true;
        task.pushLog("⏹ 收到立即停止请求：正在中止活跃项并清理临时文件...", "warn");
        for (const w of task.workers.values()) w.abortController.abort();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "POST" && action === "stop-worker") {
        const body = await readJsonBody(req);
        const w = task.workers.get(body.workerId);
        if (w) {
          task.pushLog(`⏹ 手动中止：${w.name}`, "warn");
          w.abortController.abort();
        }
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "POST" && action === "retry-item") {
        const body = await readJsonBody(req);
        if (body.id && task.queueById.has(body.id) && !task.isItemActive(body.id)) {
          const old = task.state.items[body.id];
          task.state.items[body.id] = old?.cached_search ? { status: "pending", cached_search: old.cached_search } : { status: "pending" };
          task.saveState();
          task.pushLog(`已重置为待处理：${task.queueById.get(body.id).name}`);
        }
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "POST" && action === "retry-failed") {
        let cnt = 0;
        for (const [id, rec] of Object.entries(task.state.items)) {
          if (rec.status === "failed" && !task.isItemActive(id)) {
            task.state.items[id] = rec.cached_search ? { status: "pending", cached_search: rec.cached_search } : { status: "pending" };
            cnt++;
          }
        }
        task.saveState();
        task.pushLog(`已重置 ${cnt} 个失败项为待处理`);
        return sendJson(res, 200, { ok: true, count: cnt });
      }

      if (req.method === "POST" && action === "retry-skipped") {
        let cnt = 0;
        for (const [id, rec] of Object.entries(task.state.items)) {
          if (rec.status === "skipped" && !task.isItemActive(id)) {
            task.state.items[id] = { status: "pending" };
            cnt++;
          }
        }
        task.saveState();
        task.pushLog(`已重置 ${cnt} 个跳过项为待处理`);
        return sendJson(res, 200, { ok: true, count: cnt });
      }

      if (req.method === "POST" && action === "archive") {
        const body = await readJsonBody(req).catch(() => ({}));
        try {
          const archive = await archiveTaskToLibrary(task, { allowPartial: Boolean(body.allowPartial) });
          return sendJson(res, 200, { ok: true, archive });
        } catch (err) {
          return sendJson(res, err.status || 500, { error: err.message });
        }
      }

      if (req.method === "POST" && action === "sync-tags") {
        const manifestFile = path.join(task.dir, "archive-manifest.json");
        if (!fs.existsSync(manifestFile)) return sendJson(res, 400, { error: "尚无入库清单，请先执行入库" });
        const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
        try {
          const tagSync = await applyTagsFromManifest(task, manifest);
          task.meta.archive = { ...(task.meta.archive || {}), tagSync };
          writeJsonAtomic(task.metaFile, task.meta);
          task.pushLog(`标签补同步：匹配 ${tagSync.matched}、漏匹配 ${tagSync.missed}、新增关联 ${tagSync.tagsAdded}`, tagSync.missed ? "warn" : "ok");
          return sendJson(res, 200, { ok: true, tagSync });
        } catch (err) {
          return sendJson(res, err.status || 500, { error: err.message });
        }
      }

      if (req.method === "POST" && action === "cleanup-originals") {
        const body = await readJsonBody(req).catch(() => ({}));
        if (body.confirmed !== true) return sendJson(res, 400, { error: "需要 confirmed: true 确认清理原片" });
        if (task.meta.archive?.state !== "archived") return sendJson(res, 409, { error: "任务尚未入库，拒绝清理原片" });
        const targetDir = path.resolve(path.join(PENDING_CLEANUP_ROOT, task.id));
        const safeBase = path.resolve(PENDING_CLEANUP_ROOT);
        if (targetDir === safeBase || !targetDir.startsWith(safeBase + path.sep)) {
          return sendJson(res, 400, { error: "待清理路径越界" });
        }
        const freedBytes = fs.existsSync(targetDir) ? getDirSizeBytes(targetDir) : 0;
        if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
        task.meta.archive = {
          ...task.meta.archive,
          pendingCleanupBytes: 0,
          cleanedAt: new Date().toISOString(),
          freedBytes,
        };
        writeJsonAtomic(task.metaFile, task.meta);
        task.pushLog(`✓ 已清理原片暂存目录，释放 ${(freedBytes / 1024 / 1024).toFixed(1)} MB`, "ok");
        return sendJson(res, 200, { ok: true, freedBytes, archive: task.meta.archive });
      }
    }

    if (req.method === "GET" && (p === "/" || p === "/index.html")) {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(html);
    }

    res.writeHead(404);
    res.end("Not Found");
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
});

checkStorageAccess();
loadAllTasks();
sweepOrphanTmpDirs();

setInterval(() => checkStorageAccess(), 15000);
setInterval(() => pollAllRemoteNodes().catch(() => {}), 12000);

server.listen(PORT, HOST, () => {
  console.log(`Shika Media Compressor v2 listening on ${PROTO}://${HOST}:${PORT} (loaded ${tasks.size} tasks)`);
  reconcileRemoteContainers(true).catch((e) => console.error("startup reconcile error:", e.message));
});
