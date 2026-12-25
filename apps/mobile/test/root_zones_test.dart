import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shika/app/media_workspace.dart';
import 'package:shika/features/settings/media_root_sheet.dart';
import 'package:shika/library/demo_repository.dart';
import 'package:shika/library/models.dart';
import 'package:shika/library/repository.dart';
import 'package:shika/library/state_store.dart';
import 'package:shika/ui/paper.dart';
import 'package:shika/ui/preferences.dart';
import 'package:video_player_platform_interface/video_player_platform_interface.dart';

import 'media_workspace_widget_test.dart' show frames;
import 'nonblocking_widgets_test.dart' show UnreadyVideo;

class _ZoneCapableDemoRepo extends DemoLibraryRepository {
  _ZoneCapableDemoRepo() : super(MemoryStateStore(), latency: Duration.zero);

  MediaRoot? lastSavedRoot;
  final Set<String> createdTags = {};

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
  Future<void> saveRoot(MediaRoot root) async {
    lastSavedRoot = root;
    await super.saveRoot(root);
  }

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
  Future<void> editTag({String? original, String? name, bool delete = false}) async {
    if (original == null && name != null) createdTags.add(name);
    await super.editTag(original: original, name: name, delete: delete);
  }
}

void main() {
  test('MediaRoot and MediaCatalogCounts parse root zones accurately', () {
    const root = MediaRoot(
      'r-in',
      '待筛视频',
      '/inbox',
      zone: LibraryZone.inbox,
    );
    final decoded = MediaRoot.fromJson(root.toJson());
    expect(decoded.zone, LibraryZone.inbox);

    final legacy = MediaRoot.fromJson({
      'id': 'r-old',
      'name': '旧目录',
      'path': '/old',
      'available': true,
      'lastScan': '今天',
    });
    expect(legacy.zone, LibraryZone.library);

    final caps = ServiceCapabilities.fromInfo({
      'capabilities': ['typed_roots', 'root_zones', 'inbox_promote'],
    });
    expect(caps.rootZones, isTrue);
    expect(caps.inboxPromote, isTrue);

    final zones = MediaCatalogCounts.zonesFromLibraryState({
      'zones': {
        'library': {
          'media': {
            'video': {'indexed': 10},
            'pack': {'indexed': 3},
          },
        },
        'inbox': {
          'media': {
            'video': {'indexed': 4},
            'pack': {'indexed': 2},
          },
        },
      },
    });
    expect(zones?[LibraryZone.library], const MediaCatalogCounts(10, 3));
    expect(zones?[LibraryZone.inbox], const MediaCatalogCounts(4, 2));
    expect(zones?[LibraryZone.inbox]?.total, 6);
  });

  testWidgets('MediaRootSheet lets user choose inbox zone and saves it', (
    tester,
  ) async {
    final repo = _ZoneCapableDemoRepo();
    await repo.initialize();

    await tester.pumpWidget(
      MaterialApp(
        theme: Paper.theme,
        home: Scaffold(body: MediaRootSheet(repository: repo)),
      ),
    );
    await frames(tester);

    expect(find.byKey(const Key('root-zone')), findsOneWidget);
    await tester.enterText(find.byKey(const Key('root-name')), '新待筛');
    await tester.enterText(find.byKey(const Key('root-path')), '/inbox-videos');
    await tester.tap(find.byKey(const Key('root-zone')));
    await frames(tester);
    await tester.tap(find.text('待筛选区').last);
    await frames(tester);
    await tester.tap(find.byKey(const Key('root-save')));
    await frames(tester);

    expect(repo.lastSavedRoot?.zone, LibraryZone.inbox);
    expect(repo.lastSavedRoot?.name, '新待筛');
    await tester.pumpWidget(const SizedBox());
    await frames(tester);
    repo.dispose();
  });

  testWidgets('MediaWorkspace switches between library and inbox with badge', (
    tester,
  ) async {
    final original = VideoPlayerPlatform.instance;
    VideoPlayerPlatform.instance = UnreadyVideo();
    addTearDown(() => VideoPlayerPlatform.instance = original);

    final preferences = UiPreferences();
    addTearDown(preferences.dispose);

    final repo = _ZoneCapableDemoRepo();
    await repo.initialize();
    await tester.runAsync(
      () => repo.saveRoot(
        const MediaRoot('r-inbox', '待筛选', '/inbox', zone: LibraryZone.inbox),
      ),
    );
    repo.zoneCatalogCounts.value = {
      LibraryZone.library: const MediaCatalogCounts(6, 0),
      LibraryZone.inbox: const MediaCatalogCounts(3, 2),
    };
    repo.catalogCounts.value = const MediaCatalogCounts(6, 0);

    var destination = 'library';
    await tester.pumpWidget(
      MaterialApp(
        theme: Paper.theme,
        home: StatefulBuilder(
          builder: (context, setState) => MediaWorkspace(
            repository: repo,
            preferences: preferences,
            destination: destination,
            active: true,
            onNavigate: (next) => setState(() => destination = next),
            settings: const SizedBox(),
            status: const SizedBox(),
            defaultOrder: PlayOrder.sequential,
          ),
        ),
      ),
    );
    await frames(tester);

    expect(find.byKey(const Key('zone-switch-library')), findsOneWidget);
    expect(find.byKey(const Key('zone-switch-inbox')), findsOneWidget);
    expect(find.text('待筛选 5'), findsOneWidget);
    expect(find.text('媒体库'), findsWidgets);

    await tester.tap(find.byKey(const Key('zone-switch-inbox')));
    await frames(tester);

    expect(repo.zone, LibraryZone.inbox);
    expect(find.text('待筛选区'), findsOneWidget);
    expect(repo.catalogCounts.value, const MediaCatalogCounts(3, 2));

    // Switch to tags tab in inbox -> header clearly labels inbox and offers return to library.
    await tester.tap(find.byKey(const Key('nav-tags')));
    await frames(tester);
    expect(find.text('标签（待筛选）'), findsOneWidget);
    expect(find.byKey(const Key('zone-return-library')), findsOneWidget);

    await tester.tap(find.byKey(const Key('zone-return-library')));
    await frames(tester);
    expect(repo.zone, LibraryZone.library);

    await tester.pumpWidget(const SizedBox());
    await frames(tester);
    repo.dispose();
  });
}
