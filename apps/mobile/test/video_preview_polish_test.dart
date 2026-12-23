import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:video_player_platform_interface/video_player_platform_interface.dart';
import 'package:shika/features/library/browse_context.dart';
import 'package:shika/features/preview/video_preview_route.dart';
import 'package:shika/library/demo_repository.dart';
import 'package:shika/library/models.dart';
import 'package:shika/library/state_store.dart';
import 'package:shika/ui/paper.dart';
import 'package:shika/ui/playback_session.dart';
import 'package:shika/ui/player.dart';
import 'package:shika/ui/preferences.dart';

import 'player_lifecycle_test.dart' show ReadyVideo, frames;

LibraryVideo _fixtureVideo(
  String id, {
  int sizeBytes = 12 * 1024 * 1024,
  int width = 1080,
  int height = 1920,
  int seconds = 15,
}) => LibraryVideo(
  id: id,
  path: '/fixture/$id.mp4',
  rootId: 'fixture',
  portrait: height > width,
  source: MediaSource('https://fixture.invalid/$id.mp4', asset: false),
  poster: '',
  seconds: seconds,
  sizeBytes: sizeBytes,
  width: width,
  height: height,
);

void main() {
  test('LibraryVideo.safeToPreload skips large, 4K, and long unknown-size videos', () {
    expect(_fixtureVideo('normal').safeToPreload, isTrue);
    expect(
      _fixtureVideo('over-size', sizeBytes: LibraryVideo.maxPreloadBytes + 1)
          .safeToPreload,
      isFalse,
    );
    expect(
      _fixtureVideo('uhd-4k', width: 3840, height: 2160).safeToPreload,
      isFalse,
    );
    expect(
      _fixtureVideo('uhd-portrait', width: 2160, height: 3840).safeToPreload,
      isFalse,
    );
    expect(
      _fixtureVideo('unknown-long', sizeBytes: 0, width: 0, height: 0, seconds: 240)
          .safeToPreload,
      isFalse,
    );
    expect(
      _fixtureVideo('unknown-short', sizeBytes: 0, width: 0, height: 0, seconds: 30)
          .safeToPreload,
      isTrue,
    );
  });

  testWidgets(
    'MovieStage preloads only the next safe video after delay and releases on memory pressure',
    (t) async {
      final original = VideoPlayerPlatform.instance;
      VideoPlayerPlatform.instance = ReadyVideo();
      final session = PlaybackSession();
      addTearDown(() {
        unawaited(session.close());
        VideoPlayerPlatform.instance = original;
      });
      final videos = [
        _fixtureVideo('prev'),
        _fixtureVideo('curr'),
        _fixtureVideo('next-safe'),
        _fixtureVideo('next-large', sizeBytes: 200 * 1024 * 1024),
      ];

      Widget buildStage(int index) => MaterialApp(
        home: Scaffold(
          body: MovieStage(
            videos: videos,
            index: index,
            session: session,
            inlineControls: true,
            preloadAdjacent: true,
            preloadDelay: const Duration(milliseconds: 350),
            onStep: (_) async => false,
          ),
        ),
      );

      await t.pumpWidget(buildStage(1));
      await t.runAsync(() => Future<void>.delayed(Duration.zero));
      await t.pump(const Duration(milliseconds: 100));
      // Before preloadDelay expires, only the active video initializes.
      expect(
        session.debugPlayers.map((p) => p.dataSource).toList(),
        ['https://fixture.invalid/curr.mp4'],
      );

      // After preloadDelay expires, only index+1 ('next-safe') is preloaded; never 'prev'.
      await t.pump(const Duration(milliseconds: 400));
      await frames(t);
      expect(
        session.debugPlayers.map((p) => p.dataSource).toSet(),
        {
          'https://fixture.invalid/curr.mp4',
          'https://fixture.invalid/next-safe.mp4',
        },
      );

      // Memory pressure immediately releases inactive decoder and pauses further preloading.
      t.binding.handleMemoryPressure();
      await frames(t);
      expect(
        session.debugPlayers.map((p) => p.dataSource).toList(),
        ['https://fixture.invalid/curr.mp4'],
      );

      // Moving to 'next-safe' when next item is huge ('next-large') also skips preloading.
      final freshSession = PlaybackSession();
      addTearDown(() => unawaited(freshSession.close()));
      await t.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: MovieStage(
              key: const ValueKey('fresh-stage'),
              videos: videos,
              index: 2,
              session: freshSession,
              inlineControls: true,
              preloadAdjacent: true,
              preloadDelay: const Duration(milliseconds: 100),
              onStep: (_) async => false,
            ),
          ),
        ),
      );
      await t.pump(const Duration(milliseconds: 250));
      await frames(t);
      expect(
        freshSession.debugPlayers.map((p) => p.dataSource).toList(),
        ['https://fixture.invalid/next-safe.mp4'],
      );

      await t.pumpWidget(const SizedBox());
      await frames(t);
    },
  );

  testWidgets(
    'VideoPreviewRoute uses top U2-A undo pill, edge-flush Scheme A progress, and R1 rail',
    (t) async {
      final original = VideoPlayerPlatform.instance;
      VideoPlayerPlatform.instance = ReadyVideo();
      final repo = DemoLibraryRepository(
        MemoryStateStore(),
        latency: Duration.zero,
      );
      final prefs = UiPreferences(preloadAdjacent: false);
      t.view.devicePixelRatio = 1;
      t.view.physicalSize = const Size(390, 844);
      addTearDown(() {
        repo.dispose();
        prefs.dispose();
        VideoPlayerPlatform.instance = original;
        t.view.resetPhysicalSize();
        t.view.resetDevicePixelRatio();
      });
      await repo.initialize();
      final origin = VideoBrowseContext();
      await t.runAsync(
        () => repo.beginPreview(origin.entry, order: PlayOrder.sequential),
      );

      await t.pumpWidget(
        MaterialApp(
          theme: Paper.theme,
          home: VideoPreviewRoute(
            repository: repo,
            preferences: prefs,
            origin: origin,
          ),
        ),
      );
      await frames(t);

      // Scheme A progress bar sits on the boundary above the Mode A bottom dock.
      final routeRect = t.getRect(find.byKey(const Key('video-preview-route')));
      final dockRect = t.getRect(find.byKey(const Key('preview-bottom-dock')));
      final trackRect = t.getRect(find.byKey(const Key('video-progress')));
      expect(dockRect.bottom, closeTo(routeRect.bottom, 1.0));
      expect(dockRect.height, greaterThanOrEqualTo(38.0));
      expect(trackRect.bottom, closeTo(dockRect.top, 1.0));
      expect(trackRect.left, closeTo(routeRect.left, 1.0));
      expect(trackRect.right, closeTo(routeRect.right, 1.0));

      // R1 rail has 3 streamlined actions; tags entry lives in the bottom dock.
      expect(
        find.descendant(
          of: find.byKey(const Key('preview-rail')),
          matching: find.byKey(const Key('preview-tags')),
        ),
        findsNothing,
      );
      expect(
        find.descendant(
          of: find.byKey(const Key('preview-bottom-dock')),
          matching: find.byKey(const Key('preview-tags')),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: find.byKey(const Key('preview-bottom-dock')),
          matching: find.byKey(const Key('playback-time')),
        ),
        findsOneWidget,
      );

      // Tapping bottom dock tags opens the editor with top quick-add & search quick-create.
      await t.tap(find.byKey(const Key('preview-tags')));
      await frames(t);
      expect(find.byKey(const Key('tag-assignment-new')), findsOneWidget);
      expect(find.byKey(const Key('tag-assignment-add')), findsOneWidget);
      final newFieldTop =
          t.getTopLeft(find.byKey(const Key('tag-assignment-new'))).dy;
      final searchFieldTop =
          t.getTopLeft(find.byKey(const Key('tag-assignment-search'))).dy;
      expect(newFieldTop, lessThan(searchFieldTop));
      await t.enterText(find.byKey(const Key('tag-assignment-search')), '夜色测试');
      await frames(t);
      final quickCreate = find.byKey(const Key('tag-assignment-quick-create'));
      expect(quickCreate, findsOneWidget);
      await t.tap(quickCreate);
      await frames(t);
      await t.tap(find.byKey(const Key('tag-assignment-save')));
      await frames(t);
      expect(
        repo.current!.tags.map(repo.tagName),
        contains('夜色测试'),
      );

      // Horizontal drag on the video surface shows seek preview pill and seeks.
      final surface = find.byKey(const Key('video-gesture-surface'));
      final drag = await t.startGesture(t.getCenter(surface));
      await drag.moveBy(const Offset(100, 0));
      await t.pump();
      expect(find.byKey(const Key('seek-preview-pill')), findsOneWidget);
      await drag.up();
      await frames(t);
      expect(find.byKey(const Key('seek-preview-pill')), findsNothing);

      // R1 rail speed selector updates the active player speed.
      await t.tap(find.byKey(const Key('preview-speed')));
      await frames(t);
      await t.tap(find.text('1.5×'));
      await frames(t);
      expect(
        t
            .widget<MovieStage>(find.byType(MovieStage))
            .session!
            .debugPlayers
            .single
            .value
            .playbackSpeed,
        1.5,
      );

      // Quick delete triggers top U2-A undo pill far above the bottom progress bar.
      final removedId = repo.current!.id;
      await t.tap(find.byKey(const Key('preview-quick-delete')));
      await frames(t);
      final undoPill = find.byKey(const Key('preview-undo-notice'));
      expect(undoPill, findsOneWidget);
      final pillRect = t.getRect(undoPill);
      final touchRect = t.getRect(find.byKey(const Key('video-progress-touch')));
      expect(pillRect.overlaps(touchRect), isFalse);
      expect(pillRect.top, lessThan(routeRect.height * 0.25));

      // Undo button restores the removed video and dismisses the pill.
      await t.tap(find.byKey(const Key('preview-undo-button')));
      await frames(t);
      expect(undoPill, findsNothing);
      expect(repo.snapshot.videos.any((v) => v.id == removedId), isTrue);

      // Close button immediately dismisses the notice pill without waiting for timer.
      await t.tap(find.byKey(const Key('preview-quick-delete')));
      await frames(t);
      expect(undoPill, findsOneWidget);
      await t.tap(find.byKey(const Key('preview-notice-close')));
      await frames(t);
      expect(undoPill, findsNothing);

      await t.pumpWidget(const SizedBox());
      await frames(t);
      expect(t.takeException(), isNull);
    },
  );
}
