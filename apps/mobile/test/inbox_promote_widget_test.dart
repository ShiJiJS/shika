import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shika/app/media_workspace.dart';
import 'package:shika/features/library/inbox_promote_sheet.dart';
import 'package:shika/library/demo_repository.dart';
import 'package:shika/library/models.dart';
import 'package:shika/library/repository.dart';
import 'package:shika/library/state_store.dart';
import 'package:shika/ui/paper.dart';
import 'package:shika/ui/preferences.dart';
import 'package:video_player_platform_interface/video_player_platform_interface.dart';

import 'media_workspace_widget_test.dart' show frames;
import 'nonblocking_widgets_test.dart' show UnreadyVideo;

class _PromoteDemoRepo extends DemoLibraryRepository {
  _PromoteDemoRepo() : super(MemoryStateStore(), latency: Duration.zero);

  InboxPromoteTask? Function(String requestId)? customSubmit;
  InboxPromoteTask? Function(String requestId)? customPoll;
  int pollCalls = 0;

  @override
  ServiceCapabilities get capabilities => ServiceCapabilities(const [
    'typed_roots',
    'root_zones',
    'inbox_promote',
    'media_catalog_counts',
    'image_packs',
    'pack_tags',
    'pack_tag_names',
    'fixed_video_sessions',
    'versioned_video_queue',
    'video_entry_anchors',
  ]);

  @override
  Future<CatalogPage<LibraryPack>> loadPacks(
    PackQuery query, {
    int offset = 0,
    int limit = 24,
  }) async => CatalogPage(items: const [], total: 0, offset: offset, limit: limit);

  @override
  Future<CatalogPage<PackTag>> loadPackTags({
    String search = '',
    int offset = 0,
    int limit = 50,
  }) async => CatalogPage(items: const [], total: 0, offset: offset, limit: limit);

  @override
  Future<InboxPromoteTask> submitInboxPromote({
    required MediaKind kind,
    Set<String>? ids,
    String? folderPath,
    required String targetRootId,
    bool preserveSubpath = true,
    String? targetSubpath,
    required String requestId,
  }) async {
    final override = customSubmit?.call(requestId);
    if (override != null) return override;
    return super.submitInboxPromote(
      kind: kind,
      ids: ids,
      folderPath: folderPath,
      targetRootId: targetRootId,
      preserveSubpath: preserveSubpath,
      targetSubpath: targetSubpath,
      requestId: requestId,
    );
  }

  @override
  Future<InboxPromoteTask> readInboxPromote(String requestId) async {
    pollCalls++;
    final override = customPoll?.call(requestId);
    if (override != null) return override;
    return super.readInboxPromote(requestId);
  }
}

void main() {
  testWidgets(
    'InboxPromoteSheet filters library roots, previews subpath, polls and pops',
    (tester) async {
      final repo = _PromoteDemoRepo();
      await repo.initialize();
      await tester.runAsync(() => repo.saveRoot(
        const MediaRoot(
          'r-in',
          '待筛视频',
          '/inbox',
          zone: LibraryZone.inbox,
        ),
      ));
      await tester.runAsync(() => repo.saveRoot(
        const MediaRoot(
          'r-lib-pack',
          '主库图包',
          '/lib-packs',
          kind: MediaKind.pack,
          zone: LibraryZone.library,
        ),
      ));
      await tester.runAsync(() => repo.saveRoot(
        const MediaRoot(
          'r-lib-off',
          '停用视频',
          '/lib-off',
          enabled: false,
          zone: LibraryZone.library,
        ),
      ));

      repo.customSubmit = (reqId) => InboxPromoteTask(
        id: 't1',
        kind: 'inbox_promote_videos',
        status: 'queued',
        phase: 'queued',
        targetRootId: 'r1',
        total: 1,
        processed: 0,
        succeeded: 0,
        failed: 0,
        conflicts: 0,
      );
      repo.customPoll = (reqId) => InboxPromoteTask(
        id: 't1',
        kind: 'inbox_promote_videos',
        status: 'completed',
        phase: 'completed',
        targetRootId: 'r1',
        total: 1,
        processed: 1,
        succeeded: 1,
        failed: 0,
        conflicts: 0,
        items: const [
          InboxPromoteItem(
            id: 'v-in',
            name: 'clip.mp4',
            sourcePath: '/inbox/真人/作者A/clip.mp4',
            destinationPath: '/videos/真人/作者A/clip.mp4',
            outcome: 'succeeded',
          ),
        ],
      );

      InboxPromoteTask? result;
      await tester.pumpWidget(
        MaterialApp(
          theme: Paper.theme,
          home: Builder(
            builder: (context) => Scaffold(
              body: Center(
                child: ElevatedButton(
                  onPressed: () async {
                    result = await showModalBottomSheet<InboxPromoteTask?>(
                      context: context,
                      isScrollControlled: true,
                      builder: (_) => InboxPromoteSheet(
                        repository: repo,
                        kind: MediaKind.video,
                        ids: {'v-in'},
                        samplePaths: const ['/inbox/真人/作者A/clip.mp4'],
                        count: 1,
                        pollInterval: const Duration(milliseconds: 10),
                      ),
                    );
                  },
                  child: const Text('open'),
                ),
              ),
            ),
          ),
        ),
      );
      await frames(tester);
      await tester.tap(find.text('open'));
      await frames(tester);

      // Default preserves inbox relative path.
      expect(
        tester.widget<SelectableText>(find.byKey(const Key('promote-path-preview'))).data,
        '/videos/真人/作者A/clip.mp4',
      );

      // Only enabled available library video roots appear.
      await tester.tap(find.byKey(const Key('promote-target-root')));
      await frames(tester);
      expect(find.byKey(const Key('promote-target-root-r1')), findsWidgets);
      expect(find.byKey(const Key('promote-target-root-r2')), findsWidgets);
      expect(find.byKey(const Key('promote-target-root-r-in')), findsNothing);
      expect(find.byKey(const Key('promote-target-root-r-lib-pack')), findsNothing);
      expect(find.byKey(const Key('promote-target-root-r-lib-off')), findsNothing);
      await tester.tap(find.text('视频收藏').last);
      await frames(tester);

      // Uncheck preserve subpath -> flattens to root.
      await tester.tap(find.byKey(const Key('promote-preserve-subpath')));
      await frames(tester);
      expect(
        tester.widget<SelectableText>(find.byKey(const Key('promote-path-preview'))).data,
        '/videos/clip.mp4',
      );

      // Custom subpath overrides.
      await tester.enterText(
        find.byKey(const Key('promote-target-subpath')),
        '精选/作者B',
      );
      await frames(tester);
      expect(
        tester.widget<SelectableText>(find.byKey(const Key('promote-path-preview'))).data,
        '/videos/精选/作者B/clip.mp4',
      );

      await tester.tap(find.byKey(const Key('promote-confirm')));
      await frames(tester);
      await tester.pump(const Duration(milliseconds: 20));
      await frames(tester);

      expect(repo.pollCalls, greaterThanOrEqualTo(1));
      expect(result?.succeeded, 1);

      await tester.pumpWidget(const SizedBox());
      await frames(tester);
      repo.dispose();
    },
  );

  testWidgets('InboxPromoteSheet displays Chinese conflict summary until dismissed', (
    tester,
  ) async {
    final repo = _PromoteDemoRepo();
    await repo.initialize();

    repo.customSubmit = (reqId) => const InboxPromoteTask(
      id: 't-conflict',
      kind: 'inbox_promote_videos',
      status: 'completed',
      phase: 'completed',
      targetRootId: 'r1',
      total: 2,
      processed: 2,
      succeeded: 1,
      failed: 1,
      conflicts: 1,
      items: [
        InboxPromoteItem(
          id: 'v1',
          name: 'ok.mp4',
          sourcePath: '/inbox/ok.mp4',
          destinationPath: '/videos/ok.mp4',
          outcome: 'succeeded',
        ),
        InboxPromoteItem(
          id: 'v2',
          name: 'dup.mp4',
          sourcePath: '/inbox/dup.mp4',
          destinationPath: '/videos/dup.mp4',
          outcome: 'conflict',
          error: 'destination_exists',
        ),
      ],
    );

    InboxPromoteTask? result;
    await tester.pumpWidget(
      MaterialApp(
        theme: Paper.theme,
        home: Builder(
          builder: (context) => Scaffold(
            body: Center(
              child: ElevatedButton(
                onPressed: () async {
                  result = await showModalBottomSheet<InboxPromoteTask?>(
                    context: context,
                    isScrollControlled: true,
                    builder: (_) => InboxPromoteSheet(
                      repository: repo,
                      kind: MediaKind.video,
                      ids: {'v1', 'v2'},
                      samplePaths: const ['/inbox/ok.mp4'],
                      count: 2,
                    ),
                  );
                },
                child: const Text('open'),
              ),
            ),
          ),
        ),
      ),
    );
    await frames(tester);
    await tester.tap(find.text('open'));
    await frames(tester);
    await tester.tap(find.byKey(const Key('promote-confirm')));
    await frames(tester);

    expect(find.byKey(const Key('promote-result-summary')), findsOneWidget);
    expect(find.text('成功 1 个 · 重名冲突 1 个'), findsOneWidget);
    expect(find.text('dup.mp4'), findsOneWidget);
    expect(find.text('主库目标位置已存在同名文件或目录'), findsOneWidget);
    expect(result, isNull);

    await tester.tap(find.byKey(const Key('promote-done')));
    await frames(tester);
    expect(result?.conflicts, 1);

    await tester.pumpWidget(const SizedBox());
    await frames(tester);
    repo.dispose();
  });

  testWidgets('InboxPromoteSheet hides custom folder input for multiple packs', (
    tester,
  ) async {
    final repo = _PromoteDemoRepo();
    await repo.initialize();
    await tester.runAsync(
      () => repo.saveRoot(
        const MediaRoot(
          'r-lib-pack',
          '主库图包',
          '/lib-packs',
          kind: MediaKind.pack,
          zone: LibraryZone.library,
        ),
      ),
    );

    await tester.pumpWidget(
      MaterialApp(
        theme: Paper.theme,
        home: Scaffold(
          body: InboxPromoteSheet(
            repository: repo,
            kind: MediaKind.pack,
            ids: {'p1'},
            samplePaths: const ['/inbox-packs/套图A'],
            count: 1,
          ),
        ),
      ),
    );
    await frames(tester);
    expect(find.byKey(const Key('promote-target-subpath')), findsOneWidget);
    expect(
      tester.widget<SelectableText>(find.byKey(const Key('promote-path-preview'))).data,
      '/lib-packs/套图A',
    );

    await tester.pumpWidget(
      MaterialApp(
        theme: Paper.theme,
        home: Scaffold(
          body: InboxPromoteSheet(
            repository: repo,
            kind: MediaKind.pack,
            ids: {'p1', 'p2'},
            samplePaths: const ['/inbox-packs/套图A'],
            count: 2,
          ),
        ),
      ),
    );
    await frames(tester);
    expect(find.byKey(const Key('promote-target-subpath')), findsNothing);
    expect(
      tester.widget<SelectableText>(find.byKey(const Key('promote-path-preview'))).data,
      '/lib-packs/套图A 等共 2 个图包',
    );

    await tester.pumpWidget(const SizedBox());
    await frames(tester);
    repo.dispose();
  });

  testWidgets('MediaWorkspace shows promote only in inbox and moves video to library', (
    tester,
  ) async {
    final original = VideoPlayerPlatform.instance;
    VideoPlayerPlatform.instance = UnreadyVideo();
    addTearDown(() => VideoPlayerPlatform.instance = original);

    final preferences = UiPreferences();
    addTearDown(preferences.dispose);

    final repo = _PromoteDemoRepo();
    await repo.initialize();
    await tester.runAsync(
      () => repo.saveRoot(
        const MediaRoot(
          'r2',
          '待筛目录',
          '/collection',
          zone: LibraryZone.inbox,
        ),
      ),
    );

    await tester.pumpWidget(
      MaterialApp(
        theme: Paper.theme,
        home: MediaWorkspace(
          repository: repo,
          preferences: preferences,
          destination: 'library',
          active: true,
          onNavigate: (_) {},
          settings: const SizedBox(),
          status: const SizedBox(),
          defaultOrder: PlayOrder.sequential,
        ),
      ),
    );
    await frames(tester);

    // In library mode, multi-select bar does NOT show promote button.
    await tester.tap(find.byKey(const Key('catalog-select')));
    await frames(tester);
    expect(find.byKey(const Key('video-promote-selected')), findsNothing);
    await tester.tap(find.byKey(const Key('catalog-selection-cancel')));
    await frames(tester);

    // Switch to inbox mode -> multi-select shows promote button and single action menu does too.
    await tester.tap(find.byKey(const Key('zone-switch-inbox')));
    await frames(tester);

    await tester.tap(find.byKey(const Key('catalog-select')));
    await frames(tester);
    expect(find.byKey(const Key('video-promote-selected')), findsOneWidget);
    await tester.tap(find.byKey(const Key('catalog-selection-cancel')));
    await frames(tester);

    // Promote v5 (inside /collection) via item action menu.
    final menu = find.byTooltip('视频操作 庭院随拍_05.mp4');
    expect(menu, findsOneWidget);
    await tester.tap(menu);
    await frames(tester);
    expect(find.byKey(const Key('video-action-promote')), findsOneWidget);
    await tester.tap(find.byKey(const Key('video-action-promote')));
    await frames(tester);

    await tester.tap(find.byKey(const Key('promote-confirm')));
    await frames(tester);

    final moved = repo.snapshot.videos.firstWhere((v) => v.id == 'v5');
    expect(moved.rootId, 'r1');
    expect(moved.path, '/videos/新收藏/庭院随拍_05.mp4');

    await tester.pumpWidget(const SizedBox());
    await frames(tester);
    repo.dispose();
  });
}
