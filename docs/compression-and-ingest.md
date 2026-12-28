[项目首页](../README.md) · [文档导航](README.md)

# 压缩与入库统一流程

拾刻的媒体压缩服务（`services/compressor`，默认端口 `8762`）已经合并进拾刻仓库，并与 `shika-server`（默认端口 `8760`）在同一个 Compose 项目内协同工作。**手机 App 保持现有形态不变**，压缩、入库、标签继承和原片清理都在 Web 压缩中心（或通过 API）完成。

## 一、整体流程图

```text
新资源来源
  ├── 路线 A：已挑选好的资源（如 TG 收集）
  │     └── NAS 同盘解压整理（按标准目录格式）
  │           └── 放入 <压缩工作区>/to-compress/<批次名>/
  │                 └── 在压缩中心创建任务 → 压制 → 一键入库 → 自动扫库/写标签 → 抽看确认 → 一键清理原片
  │
  └── 路线 B：需要筛选的大批资源（手动下载大包等）
        └── NAS 同盘解压整理（按标准目录格式）
              └── 放入 <待筛选区>/videos/ 或 <待筛选区>/packs/
                    └── 手机 App 切到「待筛选」刷看、删废片、打标签
                          ├── 无需压缩 → App 内直接移入主库（保留标签）
                          └── 需要压缩 → 压缩中心选待筛选目录 → 压制 → 一键入库（自动继承待筛选区标签）→ 抽看确认 → 一键清理原片
```

下游如有便携库（例如软路由挂载盘），在 NAS 主库扫描完成、标签核对无误后，按目录同步并保持标签一致即可。

## 二、目录结构与挂载约定

| 角色 | 容器内路径 | 建议存放方式 |
| --- | --- | --- |
| 正式视频库（`main`） | `/media` | 按大类与作者归档：`真人/作者A/视频.mp4`、`动漫/作者B/视频.mp4` |
| 正式图包库（`cos-packs`） | `/packs-cos` | 一级平铺：`作者 - 标题 [NP-SIZE]/`，目录内直接放图片 |
| 待筛选视频（`inbox-media`） | `/inbox-media`（压缩容器内 `/inbox/videos`） | 沿用主库结构：`真人/作者A/`、`动漫/作者B/` |
| 待筛选图包（`inbox-packs`） | `/inbox-packs`（压缩容器内 `/inbox/packs`） | 一级平铺，每个文件夹一个图包 |
| 压缩工作区 | `/shika_work` | 内含 `to-compress/`、`video-compressed/`、`packs-compressed/`、`pending-cleanup/`、`_tmp/` |

关键原则：

- **同一块盘内移动**优先使用原子重命名，不经过 Mac SMB 反复搬运；跨挂载点时自动退化为复制 + 字节校验 + 删除源文件。
- **不覆盖已有文件**：入库遇到重名时自动追加 `_1`、`_2` 后缀。
- **图包命名**：入库时按压缩后的实际文件数与总大小（MiB，向下取整）更新末尾的 `[NP-SIZE]` 标记。
- **原片不直接删除**：入库时原片先移入 `pending-cleanup/<taskId>/`，在手机 App 抽看画质与播放正常后，再在压缩中心点击「清理原片」确认释放空间。

## 三、统一压缩参数标准

### 1. 视频压缩（`ab-av1` 远程隔离子容器）

- 编码器：CPU 节点 `libx265`（30 分钟以上自动切 `fast`，其余 `medium`）；GPU 节点 `hevc_nvenc`（`p7`、`yuv420p10le`、多pass）。
- 画质底线：**`VMAF ≥ 94`**，体积上限默认 **`≤ 50%`**（`maxPercent: 50`），强制写入 `tag:v:0=hvc1` 保证苹果设备兼容。
- 跳过规则：源视频本身已经很紧、达不到体积上限时标记为 `skipped`，入库时原样复制进主库，不算失败。
- 节点隔离：编码节点信息放在私有 `compressor/nodes.json`（格式见 `services/compressor/nodes.example.json`），不写进代码仓库。无远程节点配置时也可只跑本地 libvips 图包压缩。

### 2. 图包压缩（方案 A · 保留原分辨率）

- 格式与画质：**WebP、`quality: 92`、`maxEdge: 0`（不缩放，保留原分辨率）**、`maxPercent: 90`（压缩后大于原体积 90% 的单图直接保留原件）。
- 动图/特殊格式：`.gif`、`.heic` 等非静态列表格式按原样拷贝保留，不丢文件。
- 服务端解码上限：`shika-server` 的 `VV_IMAGE_PROBE_MEMORY_MB` 默认已提高到 **`2560`**（适配 45–100 MP 原分辨率 WebP；超 80 MP 的图会自动跳过缩略图但保留原图可正常阅读）。

## 四、一键入库与标签继承

1. **连接主库口令**：在压缩中心右上角点「连接主库」，输入拾刻个人口令（仅保存在容器 `/data/shika-auth.json`，权限 `0600`，不碰 SQLite）。
2. **任务创建**：可传可选的 `tagManifest`（`{ "相对路径或图包名": ["标签1", "标签2"] }`）。如果源目录在待筛选区，入库时会自动通过 `GET /api/v1/videos?zone=inbox` 或 `GET /api/v1/packs?zone=inbox` 读取已有标签并合并。
3. **点击「一键入库」**：
   - 校验任务已停止且无未处理失败项（或勾选允许部分入库）。
   - 成品（或跳过项原件）移入 `/media` 或 `/packs-cos`，原片移入 `pending-cleanup/<taskId>/`。
   - 生成 `archive-manifest.json` 记录每条目的目标容器路径与标签。
   - 自动触发 `POST /api/v1/scans` 增量扫描并等待完成，然后按路径匹配、自动创建缺失标签并关联（`mode: "add"`）。
   - 若扫描耗时较长超时，任务会标记 `pending_scan`，之后点「同步标签」即可幂等补完。
4. **点击「清理原片」**：抽看确认主库成品正常后，二次确认永久删除 `pending-cleanup/<taskId>/`。

## 五、部署与配置要点

1. 参考 [deploy/fnos/compose.yaml](../deploy/fnos/compose.yaml) 和 [deploy/fnos/.env.example](../deploy/fnos/.env.example)。
2. 构建压缩服务镜像：
   ```bash
   docker build -t shika-compressor:1.0.4 services/compressor
   ```
3. 在部署目录创建私有 `compressor/nodes.json`、`compressor/keys/`（SSH 私钥权限 `600`，属主 `1000:1000`）和 `compressor/data/`。
4. 启用压缩服务：
   ```bash
   docker compose --profile compressor up -d
   ```
   容器内通过 `http://server:8760` 访问 `shika-server`，与主库共享 Docker 网络，不直接挂载数据库目录。

## 六、关于 Mac 端打标流程（非常规备选）

`skills/video-tagging`（Mac 端视觉模型批量打标 / 旧标签精简归并）**保留但不作为默认流程**。日常新入库视频直接走本页流程（在待筛选区人工打标或在入库 manifest 指定标签）；只有明确需要 AI 批量补标、旧标签整理或跨库迁移重匹配时才手动启用。
