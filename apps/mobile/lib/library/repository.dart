import 'package:flutter/foundation.dart';

import 'models.dart';
import 'pack_models.dart';
import 'pack_reading.dart';
import 'pack_files.dart';
import 'pack_trash.dart';
import 'pack_purge.dart';
import 'maintenance_tasks.dart';
import 'playback_defaults.dart';
import 'scan_report.dart';
import 'request_scope.dart';
export 'scan_report.dart';
import 'pack_missing.dart';
export 'pack_missing.dart';
export 'playback_defaults.dart';
export 'maintenance_tasks.dart';
export 'pack_purge.dart';
export 'pack_trash.dart';
export 'pack_files.dart';
export 'pack_reading.dart';
export 'pack_models.dart';

/// This boundary describes client-visible behavior, independent of transport.
/// Server and demo providers implement it; widgets never access NAS files.
/// A server snapshot is a cache of visited pages, not the complete catalog:
/// use paged reads and server totals, and keep list queries separate from the
/// explicit commands that create playback/reading sessions or record opens.
abstract class LibraryRepository extends ChangeNotifier {
  PackMissingCatalog createPackMissing() =>
      throw const LibraryFailure('当前服务尚不支持图包缺失管理，请升级服务端');
  PlaybackDefaultsGateway createPlaybackDefaults() =>
      throw const LibraryFailure('当前服务尚不支持服务端默认播放顺序，请升级服务端');
  Future<PlayOrder> defaultVideoOrder(PlayOrder fallback) async => fallback;
  PackRestorePlans createPackRestorePlans() =>
      throw const LibraryFailure('当前服务尚不支持整份恢复计划，请升级服务端');
  MaintenanceTaskCatalog createMaintenanceTasks() =>
      throw const LibraryFailure('当前服务尚不支持操作任务，请升级服务端');
  int? get maintenancePendingCount => null;
  bool get maintenanceNeedsCheck =>
      fileOperationPending || backupRestorePending;
  PackPurgeGateway createPackPurge() =>
      throw const LibraryFailure('当前服务尚不支持图包永久删除，请升级服务端');
  PackTrashCatalog createPackTrash() =>
      throw const LibraryFailure('当前服务尚不支持图包回收站，请升级服务端');
  PackFiles createPackFiles() =>
      throw const LibraryFailure('当前服务尚不支持图包回收，请升级服务端');
  int _packFilesRevision = 0;
  int get packFilesRevision => _packFilesRevision;
  void packFilesChanged() {
    _packFilesRevision++;
    notifyListeners();
  }

  PackReader createPackReader() =>
      throw const LibraryFailure('当前服务尚不支持图包阅读，请升级服务端');
  Future<Set<String>> selectVideoIds(VideoEntryScope entry) =>
      Future.error(const LibraryFailure('当前服务尚不支持跨页全选，请升级服务端'));
  Future<Set<String>> selectPackIds(PackQuery query) =>
      Future.error(const LibraryFailure('当前服务尚不支持跨页全选，请升级服务端'));
  void cancelVideoSelection() {}
  void cancelPackSelection() {}
  Future<PackTagNames> resolvePackTags(Set<String> ids) =>
      Future.error(const LibraryFailure('当前服务尚不支持按ID读取标签名称，请升级服务端'));
  void cancelPackTagNamesRead() {}
  Future<CatalogPage<LibraryPack>> restorePackEntry(
    PackQuery query, {
    required List<String> anchors,
    required int fallbackIndex,
    int limit = 24,
  }) => Future.error(const LibraryFailure('当前服务尚不支持图包原位返回，请升级服务端'));
  Future<CatalogPage<VideoTag>> loadVideoTags({
    String search = '',
    int offset = 0,
    int limit = 50,
  }) async {
    final all = snapshot.tags
        .where((id) => tagName(id).contains(search))
        .toList();
    return CatalogPage(
      items: all
          .skip(offset)
          .take(limit)
          .map((id) => VideoTag(id, tagName(id), tagVideoCount(id))),
      total: all.length,
      offset: offset,
      limit: limit,
    );
  }

  void cancelVideoTagRead() {}

  /// Optional read-only summary of the latest available, actually opened pack.
  /// Its read lifetime must not cancel catalog paging. Reading never opens it.
  Future<LibraryPack?> loadPackContinuation() async => null;
  Future<CatalogPage<LibraryPack>> loadPacks(
    PackQuery query, {
    int offset = 0,
    int limit = 24,
  }) => Future.error(const LibraryFailure('当前服务尚不支持图包，请升级服务端'));
  Future<CatalogPage<PackTag>> loadPackTags({
    String search = '',
    int offset = 0,
    int limit = 50,
  }) => Future.error(const LibraryFailure('当前服务尚不支持图包标签，请升级服务端'));
  Future<CatalogPage<FolderEntry>> loadPackDirectories(
    String parent, {
    int offset = 0,
    int limit = 50,
  }) => Future.error(const LibraryFailure('当前服务尚不支持图包目录，请升级服务端'));
  Future<void> editPackTag({
    String? original,
    String? name,
    bool delete = false,
  }) => Future.error(const LibraryFailure('当前服务尚不支持图包标签，请升级服务端'));
  Future<PackTag> createPackTag(String name) =>
      Future.error(const LibraryFailure('当前服务尚不支持图包标签，请升级服务端'));
  Future<void> setPackTags(
    Set<String> ids,
    Set<String> tags, {
    bool replace = false,
  }) => Future.error(const LibraryFailure('当前服务尚不支持图包标签，请升级服务端'));
  void cancelPackRead() {}
  void cancelPackTagRead() {}
  void cancelPackDirectoryRead() {}
  final ValueNotifier<String?> scanStatus = ValueNotifier(null);
  final libraryPreparation = ValueNotifier(const LibraryPreparation());
  final catalogCounts = ValueNotifier<MediaCatalogCounts?>(null);
  final ValueNotifier<LibraryZone> activeZone = ValueNotifier(
    LibraryZone.library,
  );
  LibraryZone get zone => activeZone.value;
  final ValueNotifier<Map<LibraryZone, MediaCatalogCounts>?> zoneCatalogCounts =
      ValueNotifier(null);
  bool get hasInboxZone =>
      capabilities.rootZones &&
      (snapshot.roots.any((r) => r.zone == LibraryZone.inbox) ||
          (zoneCatalogCounts.value?[LibraryZone.inbox]?.total ?? 0) > 0);
  void setActiveZone(LibraryZone next) {
    if (next == activeZone.value) return;
    activeZone.value = next;
    cancelVideoRead();
    cancelFolderRead();
    cancelTrashRead();
    cancelVideoTagRead();
    cancelPackRead();
    cancelPackTagRead();
    cancelPackDirectoryRead();
    catalogCounts.value = zoneCatalogCounts.value?[next];
    notifyListeners();
  }

  Future<void> refreshCatalogCounts() async {}
  Future<void> requestScan() => refresh();
  Future<void> requestRootScan(String rootId) =>
      Future.error(const LibraryFailure('当前服务不支持单独扫描目录，请升级服务端'));
  Future<ScanReport> loadScanReport(String taskId, {RequestScope? cancel}) =>
      Future.error(const LibraryFailure('当前服务未提供扫描问题明细'));
  final ValueNotifier<String?> backupStatus = ValueNotifier(null);
  final ValueNotifier<String?> fileStatus = ValueNotifier(null);
  ServiceCapabilities get capabilities => const ServiceCapabilities.legacy();
  bool get backupRestorePending => false;
  Object get connectionIdentity => this;

  /// Only cancel an in-flight connection, without changing the active library.
  void cancelConnection() {}
  bool get canDisconnect => false;
  Future<void> disconnect() =>
      Future.error(const LibraryFailure('当前连接不支持退出登录'));
  Future<void> reconcileBackupRestore() async {}
  @override
  void dispose() {
    scanStatus.dispose();
    libraryPreparation.dispose();
    catalogCounts.dispose();
    activeZone.dispose();
    zoneCatalogCounts.dispose();
    backupStatus.dispose();
    fileStatus.dispose();
    super.dispose();
  }

  Future<String?> playbackFailure(MediaSource source) async => null;
  LibrarySnapshot get snapshot;
  Future<void> initialize();
  List<LibraryVideo> query({
    VideoQuery? scope,
    String search = '',
    int offset = 0,
    int limit = 100000,
  });
  List<FolderEntry> folders(String parent);
  Future<VideoPage> loadVideos({
    VideoQuery? scope,
    String search = '',
    int offset = 0,
    int limit = 24,
  }) async {
    final items = query(scope: scope, search: search);
    return VideoPage(
      items: items.skip(offset).take(limit),
      total: items.length,
      offset: offset,
      limit: limit,
    );
  }

  Future<List<FolderEntry>> loadFolders(String parent) async =>
      folders(parent)
          .map(
            (folder) => FolderEntry(
              folder.name,
              folder.path,
              available: folder.available,
              id: folder.id,
              videoCount:
                  folder.videoCount ??
                  query(scope: VideoQuery(folder: folder.path)).length,
            ),
          )
          .toList();
  Future<VideoPage> loadVideoEntry(
    VideoEntryScope entry, {
    int offset = 0,
    int limit = 24,
  }) {
    if (entry.source != BrowseSource.library || entry.sort != VideoSort.path) {
      throw const LibraryFailure('当前服务尚不支持此入口，请升级服务端');
    }
    return loadVideos(
      scope: entry.query,
      search: entry.search,
      offset: offset,
      limit: limit,
    );
  }

  Future<void> beginPreview(
    VideoEntryScope entry, {
    String? anchor,
    PlayOrder? order,
  }) => Future.error(const LibraryFailure('当前服务尚不支持固定预览范围，请升级服务端'));
  Future<VideoPage> restoreVideoEntry(
    VideoEntryScope entry, {
    required List<String> anchors,
    required int fallbackIndex,
    int limit = 24,
  }) => Future.error(const LibraryFailure('当前服务尚不支持返回位置恢复，请升级服务端'));
  bool get fixedPreview => false;
  VideoEntryScope? get savedPreviewEntry => null;
  bool get supportsFixedPreviews =>
      capabilities.fixedVideoSessions &&
      capabilities.versionedVideoQueue &&
      capabilities.videoEntryAnchors;
  bool get previewFinished => false;
  String get playbackSequenceIdentity => playbackIdentity;
  Future<void> changePreviewOrder(PlayOrder order, {bool restart = false}) =>
      Future.error(const LibraryFailure('请从媒体库选择范围开始预览'));
  Future<void> recordVideoOpened(String id) async {}
  Future<void> finishPreview() async {}
  int get playbackPosition => snapshot.position;
  int get playbackTotal => snapshot.round.length;
  String get playbackIdentity =>
      snapshot.preview?.id ?? '${snapshot.query.toJson()}-${snapshot.order}';
  Future<VideoPage> loadPlaybackVideos({int offset = 0, int limit = 48}) async {
    final ids = snapshot.round.skip(offset).take(limit);
    return VideoPage(
      items: ids.map((id) => snapshot.videos.firstWhere((v) => v.id == id)),
      total: snapshot.round.length,
      offset: offset,
      limit: limit,
    );
  }

  Future<void> moveToVideo(String id) async {
    final index = snapshot.round.indexOf(id);
    if (index >= 0) await step(index - snapshot.position);
  }

  String tagName(String id) => id;
  int tagVideoCount(String id) => query(scope: VideoQuery(tags: {id})).length;
  int get missingCount => snapshot.videos
      .where((video) => video.status == VideoStatus.missing)
      .length;
  int get trashCount => snapshot.videos
      .where((video) => video.status == VideoStatus.trash)
      .length;
  Future<VideoPage> loadTrash({int offset = 0, int limit = 24}) async {
    final items = snapshot.videos.where((v) {
      if (v.status != VideoStatus.trash) return false;
      if (!capabilities.rootZones) return true;
      final root = snapshot.roots.where((r) => r.id == v.rootId).firstOrNull;
      return root == null || root.zone == zone;
    }).toList();
    return VideoPage(
      items: items.skip(offset).take(limit),
      total: items.length,
      offset: offset,
      limit: limit,
    );
  }

  Future<VideoPage> loadMissing({int offset = 0, int limit = 24}) async {
    final items = snapshot.videos
        .where((v) => v.status == VideoStatus.missing)
        .toList();
    return VideoPage(
      items: items.skip(offset).take(limit),
      total: items.length,
      offset: offset,
      limit: limit,
    );
  }

  bool get fileOperationPending => false;
  Future<void> reconcileFileOperation() async {}
  Future<int> forgetMissingVideos() async => 0;
  void cancelVideoRead() {}
  void cancelFolderRead() {}
  void cancelTrashRead() {}
  void cancelMissingRead() {}
  String? get connectionError => null;
  Future<void> mediaUnauthorized(MediaSource source) async {}
  LibraryVideo? get current;
  Future<void> connect(String address, int port, String passphrase);
  Future<bool> connectionNeedsSetup(String address, int port) async => false;
  Future<void> setupConnection(String address, int port, String passphrase) =>
      Future.error(const LibraryFailure('当前服务不支持首次设置口令，请升级服务端'));
  Future<void> changePassphrase(String current, String replacement) =>
      Future.error(const LibraryFailure('当前服务不支持修改口令，请升级服务端'));
  Future<void> setScope(VideoQuery scope, {PlayOrder? order});
  Future<void> newRound();
  Future<void> step(int delta);
  Future<void> openVideo(String id);
  Future<void> setVideoTags(
    Set<String> ids,
    Set<String> tags, {
    bool remove = false,
    bool replace = false,
  });
  Future<void> editTag({String? original, String? name, bool delete = false});
  Future<void> deleteVideos(Set<String> ids, {required String requestId});
  Future<void> undoDelete({required String operationId});
  Future<List<String>> restoreVideos(Set<String> ids);
  Future<void> permanentlyDelete(Set<String> ids);
  Future<void> saveRoot(MediaRoot root);
  Future<InboxPromoteTask> submitInboxPromote({
    required MediaKind kind,
    Set<String>? ids,
    String? folderPath,
    required String targetRootId,
    bool preserveSubpath = true,
    String? targetSubpath,
    required String requestId,
  }) => Future.error(const LibraryFailure('当前服务尚不支持移入主库，请升级服务端'));
  Future<InboxPromoteTask> readInboxPromote(String requestId) =>
      Future.error(const LibraryFailure('当前服务尚不支持移入主库，请升级服务端'));
  Future<void> refresh();
  Future<String> exportBackupFile();
  Future<BackupPreview> inspectBackupFile(String text);
  Future<void> restoreBackup(String text, Map<String, String> rootMappings);
}

abstract interface class DemoControls {
  DemoScenario get scenario;
  Future<void> reset({DemoScenario scenario = DemoScenario.normal});
}
