import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/services.dart';
import 'package:video_player/video_player.dart';

import '../library/models.dart';
import 'paper.dart';
import 'media_layout.dart';
import 'paper_icons.dart';
import 'device_controls.dart';
import 'media_poster.dart';
import 'playback_session.dart';

class PlaybackTimeline {
  const PlaybackTimeline({
    this.position = Duration.zero,
    this.duration = Duration.zero,
    this.seeking = false,
  });

  final Duration position;
  final Duration duration;
  final bool seeking;
}

class MovieStage extends StatefulWidget {
  const MovieStage({
    super.key,
    required this.videos,
    required this.index,
    required this.onStep,
    this.suspended = false,
    this.footerBuilder,
    this.onUnauthorized,
    this.preloadAdjacent = true,
    this.preloadDelay = const Duration(milliseconds: 350),
    this.playbackSpeed = 1.0,
    this.onSpeedChanged,
    this.timelineNotifier,
    this.hideInlineTime = false,
    this.onPlaybackFailure,
    this.session,
    this.inlineControls = false,
  });
  final List<LibraryVideo> videos;
  final int index;
  final Future<bool> Function(int) onStep;
  final bool suspended;
  final Widget Function(LibraryVideo)? footerBuilder;
  final void Function(MediaSource)? onUnauthorized;
  final bool preloadAdjacent;
  final Duration preloadDelay;
  final double playbackSpeed;
  final ValueChanged<double>? onSpeedChanged;
  final ValueNotifier<PlaybackTimeline>? timelineNotifier;
  final bool hideInlineTime;
  final Future<String?> Function(LibraryVideo)? onPlaybackFailure;
  final PlaybackSession? session;
  final bool inlineControls;
  @override
  State<MovieStage> createState() => _MovieStageState();
}

class _MovieStageState extends State<MovieStage> with WidgetsBindingObserver {
  late final _session = widget.session ?? PlaybackSession();
  late final PageController _pages = PageController(initialPage: widget.index);
  bool _changing = false;
  int _transition = 0;
  double _edgeDrag = 0;
  final Set<String> _posters = {};
  String? _readyVideoId;
  bool _allowAdjacentPreload = false;
  bool _memoryConstrained = false;
  Timer? _preloadTimer;

  String? get _currentVideoId =>
      widget.index >= 0 && widget.index < widget.videos.length
      ? widget.videos[widget.index].id
      : null;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didHaveMemoryPressure() {
    _preloadTimer?.cancel();
    _preloadTimer = null;
    if (!_memoryConstrained || _allowAdjacentPreload) {
      setState(() {
        _memoryConstrained = true;
        _allowAdjacentPreload = false;
      });
    }
    unawaited(_session.releaseInactive());
  }

  void _scheduleAdjacentPreload(String videoId) {
    _preloadTimer?.cancel();
    _preloadTimer = null;
    if (!widget.preloadAdjacent ||
        widget.suspended ||
        _memoryConstrained ||
        videoId != _currentVideoId) {
      if (_allowAdjacentPreload && mounted) {
        setState(() => _allowAdjacentPreload = false);
      }
      return;
    }
    if (widget.preloadDelay <= Duration.zero) {
      if (!_allowAdjacentPreload && mounted) {
        setState(() => _allowAdjacentPreload = true);
      }
      return;
    }
    _preloadTimer = Timer(widget.preloadDelay, () {
      if (!mounted ||
          !widget.preloadAdjacent ||
          widget.suspended ||
          _memoryConstrained ||
          _currentVideoId != videoId ||
          _readyVideoId != videoId) {
        return;
      }
      if (!_allowAdjacentPreload) {
        setState(() => _allowAdjacentPreload = true);
      }
    });
  }

  void _handleActiveReady(String videoId) {
    if (!mounted || videoId != _currentVideoId) return;
    _readyVideoId = videoId;
    _scheduleAdjacentPreload(videoId);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _prefetchPosters();
  }

  void _prefetchPosters() {
    for (final video
        in widget.videos
            .skip((widget.index - 1).clamp(0, widget.videos.length))
            .take(9)) {
      if (video.poster.isEmpty || !_posters.add(video.poster)) continue;
      final ImageProvider provider = video.source.asset
          ? AssetImage(video.poster)
          : NetworkImage(video.poster, headers: video.source.headers);
      unawaited(
        precacheImage(
          provider,
          context,
          onError: (Object error, StackTrace? stack) {},
        ),
      );
    }
    if (_posters.length > 96) _posters.clear();
  }

  @override
  void didUpdateWidget(MovieStage oldWidget) {
    super.didUpdateWidget(oldWidget);
    _prefetchPosters();
    final oldVideoId =
        oldWidget.index >= 0 && oldWidget.index < oldWidget.videos.length
        ? oldWidget.videos[oldWidget.index].id
        : null;
    final nextVideoId = _currentVideoId;
    if (oldVideoId != nextVideoId) {
      _preloadTimer?.cancel();
      _preloadTimer = null;
      _allowAdjacentPreload = false;
      if (_readyVideoId != nextVideoId) _readyVideoId = null;
    } else if (!widget.preloadAdjacent || widget.suspended) {
      _preloadTimer?.cancel();
      _preloadTimer = null;
      _allowAdjacentPreload = false;
    } else if (nextVideoId != null &&
        _readyVideoId == nextVideoId &&
        !_allowAdjacentPreload &&
        !_memoryConstrained) {
      _scheduleAdjacentPreload(nextVideoId);
    }
    final roundChanged = !listEquals(
      oldWidget.videos.map((v) => v.id).toList(),
      widget.videos.map((v) => v.id).toList(),
    );
    if (roundChanged || (!_changing && oldWidget.index != widget.index)) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted &&
            _pages.hasClients &&
            !_pages.position.isScrollingNotifier.value &&
            (_pages.page! - widget.index).abs() > .001) {
          _pages.jumpToPage(widget.index);
        }
      });
    }
  }

  Future<void> _settle() async {
    if (!_pages.hasClients ||
        widget.suspended ||
        _pages.position.isScrollingNotifier.value) {
      return;
    }
    final target = _pages.page!.round();
    final delta = target - widget.index;
    final atEnd = _edgeDrag > 45 && target == widget.videos.length - 1;
    _edgeDrag = 0;
    if (delta == 0 && !atEnd) return;
    final transition = ++_transition;
    setState(() => _changing = true);
    try {
      await widget.onStep(delta == 0 ? 1 : delta);
      // The visible selection is published immediately; network persistence
      // and decoder initialization do not own the scroll gesture.
      await WidgetsBinding.instance.endOfFrame;
      if (!mounted ||
          !_pages.hasClients ||
          transition != _transition ||
          _pages.position.isScrollingNotifier.value) {
        return;
      }
      if ((_pages.page! - widget.index).abs() > .001) {
        if (MediaQuery.disableAnimationsOf(context)) {
          _pages.jumpToPage(widget.index);
        } else {
          await _pages.animateToPage(
            widget.index,
            duration: const Duration(milliseconds: 240),
            curve: Curves.easeOutCubic,
          );
        }
      }
    } finally {
      if (mounted && transition == _transition) {
        setState(() => _changing = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) =>
      NotificationListener<ScrollNotification>(
        onNotification: (notification) {
          if (notification.depth != 0) return false;
          if (notification is ScrollStartNotification) _edgeDrag = 0;
          if (notification is OverscrollNotification &&
              notification.dragDetails != null) {
            _edgeDrag += notification.overscroll;
          }
          if (notification is ScrollEndNotification) {
            WidgetsBinding.instance.addPostFrameCallback((_) {
              if (mounted) unawaited(_settle());
            });
          }
          return false;
        },
        child: PageView.builder(
          key: const Key('video-stage'),
          controller: _pages,
          scrollDirection: Axis.vertical,
          allowImplicitScrolling: true,
          physics: widget.suspended
              ? const NeverScrollableScrollPhysics()
              : const PageScrollPhysics(
                  parent: AlwaysScrollableScrollPhysics(
                    parent: ClampingScrollPhysics(),
                  ),
                ),
          itemCount: widget.videos.length,
          findChildIndexCallback: (key) {
            final index = widget.videos.indexWhere(
              (v) => ValueKey(v.id) == key,
            );
            return index < 0 ? null : index;
          },
          itemBuilder: (context, index) {
            final video = widget.videos[index];
            final canPreloadNext =
                widget.preloadAdjacent &&
                !widget.suspended &&
                !_memoryConstrained &&
                _allowAdjacentPreload &&
                index == widget.index + 1 &&
                video.safeToPreload;
            return _MoviePage(
              key: ValueKey(video.id),
              video: video,
              active: index == widget.index,
              prepare: index == widget.index || canPreloadNext,
              session: _session,
              suspended: widget.suspended,
              playbackSpeed: widget.playbackSpeed,
              onSpeedChanged: widget.onSpeedChanged,
              timelineNotifier: widget.timelineNotifier,
              hideInlineTime: widget.hideInlineTime,
              onActiveReady: _handleActiveReady,
              footer: widget.footerBuilder?.call(video),
              onUnauthorized: widget.onUnauthorized,
              onPlaybackFailure: widget.onPlaybackFailure,
              inlineControls: widget.inlineControls,
            );
          },
        ),
      );

  @override
  void dispose() {
    _preloadTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    _pages.dispose();
    if (widget.session == null) unawaited(_session.close());
    super.dispose();
  }
}

class _MoviePage extends StatefulWidget {
  const _MoviePage({
    super.key,
    required this.video,
    required this.active,
    required this.prepare,
    required this.session,
    required this.suspended,
    this.playbackSpeed = 1.0,
    this.onSpeedChanged,
    this.timelineNotifier,
    this.hideInlineTime = false,
    this.onActiveReady,
    this.footer,
    this.onUnauthorized,
    this.onPlaybackFailure,
    this.inlineControls = false,
  });
  final LibraryVideo video;
  final bool active, suspended;
  final bool prepare;
  final PlaybackSession session;
  final double playbackSpeed;
  final ValueChanged<double>? onSpeedChanged;
  final ValueNotifier<PlaybackTimeline>? timelineNotifier;
  final bool hideInlineTime;
  final ValueChanged<String>? onActiveReady;
  final Widget? footer;
  final void Function(MediaSource)? onUnauthorized;
  final Future<String?> Function(LibraryVideo)? onPlaybackFailure;
  final bool inlineControls;

  @override
  State<_MoviePage> createState() => _MoviePageState();
}

class _MoviePageState extends State<_MoviePage> with WidgetsBindingObserver {
  VideoPlayerController? _controller;
  int _generation = 0;
  String? _error;
  bool _wide = false;
  bool _resumeAfterSuspension = false;
  bool _foreground = true;
  bool _loading = false;
  bool _playRequested = false;
  bool? _orientationPlayIntent;
  late double _baseSpeed = widget.playbackSpeed;
  final _screenRevision = ValueNotifier(0);
  PaperPageRoute<void>? _fullscreenRoute;
  NavigatorState? _fullscreenNavigator;
  Completer<void>? _initializationCancelled;

  void _cancelInitialization() {
    final pending = _initializationCancelled;
    _initializationCancelled = null;
    if (pending != null && !pending.isCompleted) pending.complete();
  }

  Future<void> _initialize(
    VideoPlayerController controller,
    Duration limit,
  ) async {
    final cancelled = _initializationCancelled = Completer<void>();
    final expired = Completer<void>();
    final timer = Timer(
      limit,
      () => expired.completeError(
        TimeoutException('Video initialization timed out', limit),
      ),
    );
    try {
      await Future.any([
        controller.initialize(),
        cancelled.future,
        expired.future,
      ]);
    } finally {
      timer.cancel();
      if (identical(_initializationCancelled, cancelled)) {
        _initializationCancelled = null;
      }
    }
  }

  void _repaint() {
    if (!mounted) return;
    setState(() {});
    if (WidgetsBinding.instance.schedulerPhase ==
        SchedulerPhase.persistentCallbacks) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _screenRevision.value++;
      });
    } else {
      _screenRevision.value++;
    }
  }

  @override
  void initState() {
    super.initState();
    final lifecycle = WidgetsBinding.instance.lifecycleState;
    _foreground = lifecycle == null || lifecycle == AppLifecycleState.resumed;
    WidgetsBinding.instance.addObserver(this);
    unawaited(_load());
  }

  @override
  void didUpdateWidget(_MoviePage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.playbackSpeed != widget.playbackSpeed) {
      _baseSpeed = widget.playbackSpeed;
      final player = _controller;
      if (player != null && player.value.isInitialized) {
        unawaited(player.setPlaybackSpeed(_baseSpeed));
      }
    }
    if (oldWidget.video.id != widget.video.id ||
        oldWidget.video.source.location != widget.video.source.location ||
        !mapEquals(
          oldWidget.video.source.headers,
          widget.video.source.headers,
        )) {
      unawaited(_load());
    } else if (!widget.prepare) {
      _unload();
    } else if (!oldWidget.prepare ||
        (!oldWidget.active && widget.active && _error != null) ||
        (!_loading &&
            _error == null &&
            (_controller == null ||
                (widget.active && !widget.session.contains(_controller!))))) {
      unawaited(_load());
    } else if (!widget.active || widget.suspended) {
      if (widget.active &&
          widget.suspended &&
          (!oldWidget.active || !oldWidget.suspended)) {
        // Picking another item while a queue covers the stage requests play
        // once it closes; reopening the current item preserves its pause.
        _resumeAfterSuspension = !oldWidget.active || _playRequested;
      }
      _playRequested = false;
      unawaited(widget.session.silence(_controller));
    } else if ((!oldWidget.active ||
            (oldWidget.suspended && _resumeAfterSuspension)) &&
        _controller?.value.isInitialized == true) {
      unawaited(_activate(rewind: !oldWidget.active));
      _resumeAfterSuspension = false;
      if (!oldWidget.active) {
        final readyId = widget.video.id;
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && widget.active) widget.onActiveReady?.call(readyId);
        });
      }
    }
  }

  Future<void> _activate({required bool rewind, bool play = true}) async {
    final player = _controller, generation = _generation;
    if (player == null) return;
    _playRequested = play;
    _loading = true;
    _repaint();
    try {
      await widget.session.select(
        player,
        valid: () =>
            mounted &&
            generation == _generation &&
            widget.active &&
            !widget.suspended &&
            _foreground,
        rewind: rewind,
        play: play,
      );
    } finally {
      if (mounted && generation == _generation) {
        _loading = false;
        _repaint();
      }
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.hidden ||
        state == AppLifecycleState.detached) {
      _orientationPlayIntent = null;
    }
    _foreground = state == AppLifecycleState.resumed;
    if (state != AppLifecycleState.resumed) {
      _resumeAfterSuspension = false;
      // Rotation can briefly remove focus. Keep its decoder and timeline until
      // a real hidden/paused transition requires network resource release.
      if (widget.video.source.asset ||
          (state == AppLifecycleState.inactive &&
              _orientationPlayIntent != null)) {
        _playRequested = false;
        unawaited(widget.session.silence(_controller));
        _repaint();
      } else {
        _unload();
      }
    } else {
      final playing = _orientationPlayIntent ?? false;
      _orientationPlayIntent = null;
      if (_controller == null && widget.prepare) {
        unawaited(_load(autoplay: playing));
      } else if (widget.active && !widget.suspended && _controller != null) {
        unawaited(_activate(rewind: false, play: playing));
      }
    }
  }

  void _unload() {
    _cancelInitialization();
    ++_generation;
    _loading = false;
    _playRequested = false;
    final old = _controller;
    _controller = null;
    unawaited(widget.session.release(old));
    _repaint();
  }

  Future<void> _load({
    bool autoplay = true,
    int emptyTrackRetry = 0,
    int transientRetry = 0,
  }) async {
    _cancelInitialization();
    final generation = ++_generation;
    _loading = true;
    _playRequested = autoplay && widget.active && !widget.suspended;
    _resumeAfterSuspension = autoplay && widget.active && widget.suspended;
    final old = _controller;
    _controller = null;
    _error = null;
    _repaint();
    await widget.session.release(old);
    if (!mounted ||
        generation != _generation ||
        !widget.prepare ||
        !_foreground) {
      if (generation == _generation) _loading = false;
      return;
    }
    final source = widget.video.source;
    // This page owns lifecycle handling; the plugin must not resume independently.
    final options = VideoPlayerOptions(allowBackgroundPlayback: true);
    final next = source.asset
        ? VideoPlayerController.asset(
            source.location,
            videoPlayerOptions: options,
          )
        : VideoPlayerController.networkUrl(
            Uri.parse(source.location),
            httpHeaders: source.headers,
            videoPlayerOptions: options,
          );
    _controller = next;
    var initialized = false, failureHandled = false;
    next.addListener(() {
      if (initialized &&
          !failureHandled &&
          next.value.hasError &&
          mounted &&
          generation == _generation) {
        failureHandled = true;
        unawaited(
          _failure(next, generation, failure: next.value.errorDescription),
        );
      }
    });
    try {
      if (!await widget.session.attach(next, current: widget.active)) return;
      if (!mounted ||
          generation != _generation ||
          !widget.session.contains(next)) {
        await widget.session.release(next);
        return;
      }
      await _initialize(next, Duration(seconds: widget.active ? 30 : 20));
      if (!mounted ||
          generation != _generation ||
          !widget.session.contains(next)) {
        return;
      }
      if (next.value.size.isEmpty) {
        // A native ready event can still have no video dimensions. Recreate
        // once, releasing this decoder first; audio-only success is not video.
        if (emptyTrackRetry == 0 && widget.prepare && _foreground) {
          await _load(
            autoplay: autoplay,
            emptyTrackRetry: 1,
            transientRetry: transientRetry,
          );
          return;
        }
        throw UnsupportedError('No decoded video track');
      }
      initialized = true;
      await next.setVolume(0);
      await next.setLooping(true);
      await next.setPlaybackSpeed(_baseSpeed);
      await next.seekTo(Duration.zero);
      if (widget.active) {
        if (!widget.suspended) {
          await widget.session.select(
            next,
            valid: () =>
                mounted &&
                generation == _generation &&
                widget.active &&
                !widget.suspended &&
                _foreground,
            play: autoplay,
          );
        }
        if (mounted && generation == _generation && widget.active) {
          widget.onActiveReady?.call(widget.video.id);
        }
      }
    } catch (error) {
      final description = error.toString().toLowerCase();
      final transient =
          error is TimeoutException ||
          [
            'source error',
            '503',
            '502',
            '504',
            'socketexception',
            'connection reset',
            'connection timed out',
          ].any(description.contains);
      if (!failureHandled &&
          transient &&
          transientRetry == 0 &&
          mounted &&
          generation == _generation &&
          widget.active &&
          widget.prepare &&
          _foreground) {
        // A NAS may still be reading ahead or releasing an older HTTP Range.
        // Release before one bounded retry; stale pages never start a decoder.
        _controller = null;
        await widget.session.release(next);
        await Future<void>.delayed(const Duration(milliseconds: 800));
        if (mounted &&
            generation == _generation &&
            widget.active &&
            widget.prepare &&
            _foreground) {
          await _load(
            autoplay: autoplay,
            emptyTrackRetry: emptyTrackRetry,
            transientRetry: 1,
          );
        }
        return;
      }
      if (!failureHandled) {
        failureHandled = true;
        await _failure(next, generation, failure: error);
      }
    } finally {
      if (generation == _generation) {
        _loading = false;
        _repaint();
      }
    }
  }

  Future<void> _failure(
    VideoPlayerController player,
    int generation, {
    Object? failure,
  }) async {
    if (mounted && generation == _generation) {
      _controller = null;
      _loading = false;
      _playRequested = false;
      _error = failure is TimeoutException
          ? '视频加载较慢，请重试或上下滑动继续查看'
          : failure is UnsupportedError
          ? '当前设备无法解码这段视频，可上下滑动继续查看'
          : '这段视频暂时无法播放，可上下滑动继续查看';
      _repaint();
    }
    await widget.session.release(player);
    String? message;
    if (mounted && generation == _generation && widget.active) {
      try {
        message = await widget.onPlaybackFailure?.call(widget.video);
      } catch (_) {
        // A superseded probe must not change the new page or session.
      }
    }
    if (failure is TimeoutException && message == null) {
      message = '视频加载较慢，请重试或上下滑动继续查看';
    }
    if (failure is UnsupportedError && message == null) {
      message = '当前设备无法解码这段视频，可上下滑动继续查看';
    }
    if (mounted && generation == _generation) {
      _playRequested = false;
      _error = message ?? _error;
      _repaint();
    }
  }

  Future<void> _fullscreen() async {
    final player = _controller;
    if (player == null || !player.value.isInitialized || _wide) return;
    _orientationPlayIntent = _playRequested;
    setState(() => _wide = true);
    try {
      await SystemChrome.setPreferredOrientations([
        DeviceOrientation.landscapeLeft,
        DeviceOrientation.landscapeRight,
      ]);
      await SystemChrome.setEnabledSystemUIMode(SystemUiMode.immersiveSticky);
      if (!mounted) return;
      final navigator = _fullscreenNavigator = Navigator.of(context);
      final route = _fullscreenRoute = PaperPageRoute<void>(
        builder: (context) => Scaffold(
          backgroundColor: widget.inlineControls
              ? const Color(0xff111612)
              : Colors.black,
          body: ValueListenableBuilder<int>(
            valueListenable: _screenRevision,
            builder: (context, _, _) {
              final current = _controller;
              if (_error == null &&
                  current != null &&
                  widget.session.contains(current) &&
                  current.value.isInitialized &&
                  !current.value.size.isEmpty &&
                  !_loading) {
                return PlayerSurface(
                  controller: current,
                  name: widget.video.name,
                  fullscreen: true,
                  inlineControls: widget.inlineControls,
                  onExit: () {
                    _orientationPlayIntent = _playRequested;
                    Navigator.pop(context);
                  },
                  onSpeedChanged: (speed) {
                    _baseSpeed = speed;
                    widget.onSpeedChanged?.call(speed);
                  },
                  isPlayRequested: () => _playRequested,
                  onPlayRequested: _changePlayRequest,
                );
              }
              return Stack(
                fit: StackFit.expand,
                children: [
                  MediaPoster(
                    video: widget.video,
                    fit: BoxFit.contain,
                    onUnauthorized: () =>
                        widget.onUnauthorized?.call(widget.video.source),
                  ),
                  Center(
                    child: _error == null
                        ? const PaperCircularProgressIndicator(
                            color: Colors.white,
                          )
                        : Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Text(
                                _error!,
                                style: const TextStyle(color: Colors.white),
                                textAlign: TextAlign.center,
                              ),
                              TextButton(
                                onPressed: _load,
                                child: const Text(
                                  '重试',
                                  style: TextStyle(color: Colors.white),
                                ),
                              ),
                            ],
                          ),
                  ),
                  Positioned(
                    top: 6,
                    left: 8,
                    child: SafeArea(
                      bottom: false,
                      child: IconButton(
                        key: const Key('fullscreen-exit'),
                        tooltip: '退出全屏',
                        onPressed: () => Navigator.pop(context),
                        icon: const Icon(
                          Icons.arrow_back_ios_new,
                          color: Colors.white,
                          size: 22,
                        ),
                      ),
                    ),
                  ),
                ],
              );
            },
          ),
        ),
      );
      await navigator.push(route);
    } finally {
      _orientationPlayIntent ??= _playRequested;
      if (mounted) setState(() => _wide = false);
      _fullscreenRoute = null;
      _fullscreenNavigator = null;
      await SystemChrome.setPreferredOrientations([
        DeviceOrientation.portraitUp,
      ]);
      await SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    }
  }

  @override
  Widget build(BuildContext context) => ColoredBox(
    color: widget.inlineControls
        ? const Color(0xff111612)
        : Paper.of(context).videoSurface,
    child: Stack(
      children: [
        Positioned.fill(
          child: !widget.active
              ? MediaPoster(
                  video: widget.video,
                  fit: BoxFit.contain,
                  onUnauthorized: () =>
                      widget.onUnauthorized?.call(widget.video.source),
                )
              : _error != null
              ? EmptyView(
                  _error!,
                  action: OutlinedButton(
                    onPressed: _load,
                    child: const Text('重试'),
                  ),
                )
              : _controller == null ||
                    !widget.session.contains(_controller!) ||
                    !_controller!.value.isInitialized ||
                    _controller!.value.size.isEmpty
              ? Stack(
                  fit: StackFit.expand,
                  children: [
                    MediaPoster(
                      video: widget.video,
                      fit: BoxFit.contain,
                      onUnauthorized: () =>
                          widget.onUnauthorized?.call(widget.video.source),
                    ),
                    const Center(
                      child: PaperCircularProgressIndicator(strokeWidth: 2),
                    ),
                  ],
                )
              : PlayerSurface(
                  controller: _controller!,
                  name: widget.video.name,
                  interactionsEnabled: !widget.suspended && !_wide && !_loading,
                  inlineControls: widget.inlineControls,
                  footer: widget.footer,
                  onFullscreen: widget.video.portrait ? null : _fullscreen,
                  onSpeedChanged: (speed) {
                    _baseSpeed = speed;
                    widget.onSpeedChanged?.call(speed);
                  },
                  timelineNotifier: widget.timelineNotifier,
                  hideInlineTime: widget.hideInlineTime,
                  isPlayRequested: () => _playRequested,
                  onPlayRequested: _changePlayRequest,
                ),
        ),
      ],
    ),
  );
  void _changePlayRequest(bool playing) {
    _orientationPlayIntent = null;
    _playRequested = playing;
    _repaint();
  }

  @override
  void dispose() {
    ++_generation;
    _cancelInitialization();
    final route = _fullscreenRoute, navigator = _fullscreenNavigator;
    if (route != null && navigator != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (navigator.mounted && route.isActive) navigator.removeRoute(route);
      });
    }
    _screenRevision.dispose();
    WidgetsBinding.instance.removeObserver(this);
    unawaited(widget.session.release(_controller));
    super.dispose();
  }
}

String timeLabel(Duration d) =>
    '${d.inMinutes.toString().padLeft(2, '0')}:${(d.inSeconds % 60).toString().padLeft(2, '0')}';

class PlayerSurface extends StatefulWidget {
  const PlayerSurface({
    super.key,
    required this.controller,
    required this.name,
    this.interactionsEnabled = true,
    this.fullscreen = false,
    this.onExit,
    this.onFullscreen,
    this.footer,
    this.onSpeedChanged,
    this.timelineNotifier,
    this.hideInlineTime = false,
    this.isPlayRequested,
    this.onPlayRequested,
    this.inlineControls = false,
  });
  final VideoPlayerController controller;
  final String name;
  final bool interactionsEnabled, fullscreen;
  final VoidCallback? onExit, onFullscreen;
  final Widget? footer;
  final ValueChanged<double>? onSpeedChanged;
  final ValueNotifier<PlaybackTimeline>? timelineNotifier;
  final bool hideInlineTime;
  final bool Function()? isPlayRequested;
  final ValueChanged<bool>? onPlayRequested;
  final bool inlineControls;
  @override
  State<PlayerSurface> createState() => _PlayerSurfaceState();
}

class _PlayerSurfaceState extends State<PlayerSurface>
    with WidgetsBindingObserver {
  final _device = PlaybackDeviceControls();
  double? _previousSpeed;
  Future<void> _speedChanges = Future.value();
  Timer? _hideTimer, _feedbackTimer;
  late bool _controls = widget.fullscreen || widget.inlineControls;
  bool _seeking = false, _resumeAfterSeek = false, _deviceEnabled = true;
  int _seekGeneration = 0, _levelGeneration = 0;
  bool? _seekPlayIntent;
  double _seekStart = 0, _seekMs = 0, _seekDx = 0;
  Map<String, double>? _levels;
  String? _levelKind, _feedback;
  double _levelStart = 0, _levelDy = 0;
  ({String kind, double value, int generation})? _pendingLevel;
  bool _writingLevel = false;
  VideoPlayerController get controller => widget.controller;
  bool get _playRequested =>
      widget.isPlayRequested?.call() ??
      _seekPlayIntent ??
      controller.value.isPlaying;

  void _togglePlayback() {
    final playing = !_playRequested;
    _seekGeneration++;
    _seekPlayIntent = null;
    widget.onPlayRequested?.call(playing);
    if (!playing) _endBoost();
    unawaited(playing ? controller.play() : controller.pause());
    if (widget.inlineControls) {
      setState(() => _controls = true);
      if (playing) {
        _scheduleHide();
      } else {
        _hideTimer?.cancel();
      }
    }
  }

  void _publishTimeline() {
    final notifier = widget.timelineNotifier;
    if (notifier == null || widget.fullscreen) return;
    final v = controller.value;
    final pos = Duration(
      milliseconds: (_seeking ? _seekMs : v.position.inMilliseconds).round(),
    );
    final current = notifier.value;
    if (current.position == pos &&
        current.duration == v.duration &&
        current.seeking == _seeking) {
      return;
    }
    if (WidgetsBinding.instance.schedulerPhase ==
        SchedulerPhase.persistentCallbacks) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) {
          notifier.value = PlaybackTimeline(
            position: pos,
            duration: v.duration,
            seeking: _seeking,
          );
        }
      });
    } else {
      notifier.value = PlaybackTimeline(
        position: pos,
        duration: v.duration,
        seeking: _seeking,
      );
    }
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    controller.addListener(_publishTimeline);
    _publishTimeline();
    if (widget.fullscreen) {
      unawaited(_readLevels());
    }
    if (widget.fullscreen || widget.inlineControls) _scheduleHide();
  }

  Future<void> _readLevels() async {
    final generation = _levelGeneration;
    bool current() =>
        mounted && _deviceEnabled && generation == _levelGeneration;
    try {
      final levels = await _device.levels();
      if (current()) _levels = levels;
    } on PlatformException {
      if (current()) _message('无法读取音量或亮度');
    } on MissingPluginException {
      if (current()) _message('此设备暂不支持音量和亮度手势');
    }
  }

  void _scheduleHide() {
    _hideTimer?.cancel();
    _hideTimer = Timer(const Duration(seconds: 3), () {
      if (mounted && !_seeking && (_playRequested || !widget.inlineControls)) {
        setState(() => _controls = false);
      }
    });
  }

  void _message(String text) {
    _feedbackTimer?.cancel();
    if (mounted) setState(() => _feedback = text);
    _feedbackTimer = Timer(const Duration(milliseconds: 900), () {
      if (mounted) setState(() => _feedback = null);
    });
  }

  void _setSpeed(double speed) {
    final player = controller;
    _speedChanges = _speedChanges
        .then((_) async {
          if (player.value.isInitialized) await player.setPlaybackSpeed(speed);
          if (mounted &&
              widget.interactionsEnabled &&
              _deviceEnabled &&
              !_seeking &&
              _playRequested &&
              player.value.isInitialized) {
            await player.play();
          }
        })
        .catchError((Object _) {});
  }

  void _startBoost() {
    if (!widget.interactionsEnabled ||
        !_playRequested ||
        _previousSpeed != null) {
      return;
    }
    setState(() => _previousSpeed = controller.value.playbackSpeed);
    _setSpeed(2);
  }

  void _endBoost() {
    final previous = _previousSpeed;
    if (previous == null) return;
    _previousSpeed = null;
    _setSpeed(previous);
    if (mounted) setState(() {});
  }

  void _startSeek({double? trackX, double? trackWidth}) {
    if (!widget.interactionsEnabled || !_deviceEnabled || _seeking) return;
    _seekGeneration++;
    _endBoost();
    _hideTimer?.cancel();
    final duration = controller.value.duration.inMilliseconds.toDouble();
    _seekStart = controller.value.position.inMilliseconds.toDouble();
    _seekDx = 0;
    final initialMs =
        trackX != null && trackWidth != null && trackWidth > 0 && duration > 0
        ? (trackX / trackWidth * duration).clamp(0.0, duration)
        : _seekStart;
    _resumeAfterSeek = _playRequested;
    _seekPlayIntent = _resumeAfterSeek;
    unawaited(controller.pause());
    setState(() {
      _seeking = true;
      _controls = true;
      _seekMs = initialMs;
    });
    _publishTimeline();
  }

  void _moveSeek(
    DragUpdateDetails details, {
    bool track = false,
    double? trackWidth,
  }) {
    if (!_seeking) return;
    final duration = controller.value.duration.inMilliseconds.toDouble();
    final width = trackWidth ?? context.size!.width;
    if (width <= 0) return;
    _seekDx += details.delta.dx;
    setState(
      () => _seekMs = track
          ? (details.localPosition.dx / width * duration).clamp(0.0, duration)
          : (_seekStart + _seekDx / width * duration.clamp(0, 120000)).clamp(
              0.0,
              duration,
            ),
    );
    _publishTimeline();
  }

  Future<void> _tapSeek(double localX, double trackWidth) async {
    if (!widget.interactionsEnabled || !_deviceEnabled || trackWidth <= 0) {
      return;
    }
    final duration = controller.value.duration.inMilliseconds.toDouble();
    if (duration <= 0) return;
    final generation = ++_seekGeneration;
    final player = controller;
    final target = (localX / trackWidth * duration).clamp(0.0, duration);
    _endBoost();
    _hideTimer?.cancel();
    setState(() => _controls = true);
    try {
      await player.seekTo(Duration(milliseconds: target.round()));
    } catch (_) {
      if (mounted && generation == _seekGeneration && player == controller) {
        _message('调整进度失败，请重试');
      }
    }
    if (mounted && generation == _seekGeneration && player == controller) {
      if (_playRequested) _scheduleHide();
    }
  }

  Future<void> _finishSeek({bool cancel = false}) async {
    if (!_seeking) return;
    final generation = _seekGeneration;
    final player = controller;
    bool current() =>
        mounted && generation == _seekGeneration && player == controller;
    final resume = _resumeAfterSeek;
    final target = cancel ? _seekStart : _seekMs;
    _resumeAfterSeek = false;
    setState(() => _seeking = false);
    _publishTimeline();
    try {
      await player.seekTo(Duration(milliseconds: target.round()));
      if (current() &&
          widget.interactionsEnabled &&
          _deviceEnabled &&
          resume &&
          _playRequested) {
        await player.play();
      }
    } catch (_) {
      if (current()) _message('调整进度失败，请重试');
    }
    if (current()) {
      _seekPlayIntent = null;
      _scheduleHide();
    }
  }

  void _interruptSeek() {
    if (_seeking) unawaited(_finishSeek(cancel: true));
    // A native seek may finish after a new gesture or a return to foreground.
    _seekGeneration++;
    _seekPlayIntent = null;
  }

  void _startLevel(DragStartDetails details) {
    if (!widget.fullscreen || !widget.interactionsEnabled || !_deviceEnabled) {
      return;
    }
    _levelGeneration++;
    _pendingLevel = null;
    _endBoost();
    _feedbackTimer?.cancel();
    _levelKind = details.localPosition.dx < context.size!.width / 2
        ? 'brightness'
        : 'volume';
    _levelStart = _levels?[_levelKind] ?? .5;
    _levelDy = 0;
    if (_levels == null) unawaited(_readLevels());
  }

  void _moveLevel(DragUpdateDetails details) {
    if (_levelKind == null || !widget.interactionsEnabled || !_deviceEnabled) {
      return;
    }
    _levelDy -= details.delta.dy;
    final value = (_levelStart + _levelDy / (context.size!.height * .7)).clamp(
      0.0,
      1.0,
    );
    setState(
      () => _feedback =
          '${_levelKind == 'brightness' ? '亮度' : '音量'} ${(value * 100).round()}%',
    );
    _pendingLevel = (
      kind: _levelKind!,
      value: value,
      generation: _levelGeneration,
    );
    unawaited(_writeLevel());
  }

  Future<void> _writeLevel() async {
    if (_writingLevel) return;
    _writingLevel = true;
    try {
      while (_pendingLevel != null &&
          mounted &&
          _deviceEnabled &&
          widget.interactionsEnabled) {
        final pending = _pendingLevel!;
        _pendingLevel = null;
        bool current() =>
            mounted &&
            _deviceEnabled &&
            widget.interactionsEnabled &&
            pending.generation == _levelGeneration;
        if (!current()) continue;
        try {
          final levels = pending.kind == 'brightness'
              ? await _device.setBrightness(pending.value)
              : await _device.setVolume(pending.value);
          if (current()) _levels = levels;
        } on PlatformException {
          if (current()) {
            _message('无法调整${pending.kind == 'brightness' ? '亮度' : '音量'}');
          }
        } on MissingPluginException {
          if (current()) _message('此设备暂不支持这项手势');
        }
      }
    } finally {
      _writingLevel = false;
    }
  }

  void _finishLevel() {
    if (_levelKind == null) return;
    _levelKind = null;
    if (_feedback != null) _message(_feedback!);
    if (_controls) _scheduleHide();
  }

  void _cancelLevel() {
    _levelGeneration++;
    _levelKind = null;
    _pendingLevel = null;
    _feedbackTimer?.cancel();
    if (mounted) setState(() => _feedback = null);
  }

  static const _subtleTextShadows = [
    Shadow(color: Color(0x99000000), blurRadius: 6, offset: Offset(0, 1)),
  ];

  List<Widget> _inlineMinimalProgress(
    VideoPlayerValue value,
    Duration position,
  ) {
    final durationMs = value.duration.inMilliseconds;
    final fraction = durationMs > 0
        ? (position.inMilliseconds / durationMs).clamp(0.0, 1.0)
        : 0.0;
    final reduced = MediaQuery.disableAnimationsOf(context);
    final trackHeight = _seeking ? 5.0 : (!_playRequested ? 3.5 : 2.5);
    final dotSize = _seeking ? 10.0 : (!_playRequested ? 7.0 : 0.0);
    return [
      if (!widget.hideInlineTime)
        Positioned(
          left: 12,
          bottom: 10,
          child: IgnorePointer(
            child: PaperAnimatedOpacity(
              opacity: _controls ? 1 : 0,
              duration: MediaLayout.motion(context, 160),
              child: KeyedSubtree(
                key: const Key('playback-controls'),
                child: Text(
                  '${timeLabel(position)} / ${timeLabel(value.duration)}',
                  key: const Key('playback-time'),
                  style: const TextStyle(
                    color: Colors.white,
                    fontSize: 11.5,
                    fontFeatures: [FontFeature.tabularFigures()],
                    shadows: _subtleTextShadows,
                  ),
                ),
              ),
            ),
          ),
        ),
      Positioned(
        key: const Key('playback-controls-layer'),
        left: 0,
        right: 0,
        bottom: 0,
        height: 32,
        child: LayoutBuilder(
          builder: (context, constraints) {
            final width = constraints.maxWidth;
            final dotLeft = dotSize > 0
                ? (fraction * width - dotSize / 2).clamp(
                    0.0,
                    (width - dotSize).clamp(0.0, double.infinity),
                  )
                : 0.0;
            return GestureDetector(
              key: const Key('video-progress-touch'),
              behavior: HitTestBehavior.opaque,
              onTapUp: !widget.interactionsEnabled
                  ? null
                  : (details) =>
                        unawaited(_tapSeek(details.localPosition.dx, width)),
              onHorizontalDragStart: !widget.interactionsEnabled
                  ? null
                  : (details) => _startSeek(
                      trackX: details.localPosition.dx,
                      trackWidth: width,
                    ),
              onHorizontalDragUpdate: (details) =>
                  _moveSeek(details, track: true, trackWidth: width),
              onHorizontalDragEnd: (_) => unawaited(_finishSeek()),
              onHorizontalDragCancel: () =>
                  unawaited(_finishSeek(cancel: true)),
              child: Semantics(
                label: '播放进度',
                value:
                    '${timeLabel(position)} / ${timeLabel(value.duration)}',
                child: Align(
                  alignment: Alignment.bottomCenter,
                  child: SizedBox(
                    key: const Key('video-progress'),
                    width: width,
                    height: 12,
                    child: Stack(
                      clipBehavior: Clip.none,
                      children: [
                        Positioned(
                          left: 0,
                          right: 0,
                          bottom: 0,
                          child: AnimatedContainer(
                            duration: reduced
                                ? Duration.zero
                                : const Duration(milliseconds: 120),
                            height: trackHeight,
                            decoration: BoxDecoration(
                              color: Colors.white.withValues(alpha: .28),
                              boxShadow: const [
                                BoxShadow(
                                  color: Color(0x66000000),
                                  blurRadius: 3,
                                ),
                              ],
                            ),
                            child: FractionallySizedBox(
                              alignment: Alignment.centerLeft,
                              widthFactor: fraction,
                              child: ColoredBox(
                                color: _seeking
                                    ? Colors.white
                                    : const Color(0xffb9cba9),
                              ),
                            ),
                          ),
                        ),
                        if (dotSize > 0)
                          Positioned(
                            left: dotLeft,
                            bottom: ((trackHeight - dotSize) / 2).clamp(
                              0.0,
                              12.0,
                            ),
                            child: Container(
                              width: dotSize,
                              height: dotSize,
                              decoration: const BoxDecoration(
                                color: Colors.white,
                                shape: BoxShape.circle,
                                boxShadow: [
                                  BoxShadow(
                                    color: Color(0x88000000),
                                    blurRadius: 4,
                                  ),
                                ],
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
            );
          },
        ),
      ),
    ];
  }

  @override
  void didUpdateWidget(PlayerSurface oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != controller) {
      oldWidget.controller.removeListener(_publishTimeline);
      controller.addListener(_publishTimeline);
      _seekGeneration++;
      _seeking = false;
      _seekPlayIntent = null;
      _cancelLevel();
      _publishTimeline();
    } else if (oldWidget.timelineNotifier != widget.timelineNotifier) {
      _publishTimeline();
    }
    if (!widget.interactionsEnabled) {
      _endBoost();
      _interruptSeek();
      _cancelLevel();
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _deviceEnabled = state == AppLifecycleState.resumed;
    if (!_deviceEnabled) {
      _endBoost();
      _interruptSeek();
      _cancelLevel();
      if (widget.fullscreen) unawaited(_device.restoreBrightness());
    } else if (widget.fullscreen) {
      unawaited(_readLevels());
    }
  }

  @override
  void dispose() {
    controller.removeListener(_publishTimeline);
    _seekGeneration++;
    _levelGeneration++;
    _deviceEnabled = false;
    _pendingLevel = null;
    _hideTimer?.cancel();
    _feedbackTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    if (_previousSpeed != null) _setSpeed(_previousSpeed!);
    if (widget.fullscreen) unawaited(_device.restoreBrightness());
    super.dispose();
  }

  @override
  Widget build(
    BuildContext context,
  ) => ValueListenableBuilder<VideoPlayerValue>(
    valueListenable: controller,
    builder: (context, v, _) {
      if (v.hasError) return const EmptyView('视频播放失败，可上下滑动继续查看');
      final position = Duration(
        milliseconds: (_seeking ? _seekMs : v.position.inMilliseconds).round(),
      );
      return LayoutBuilder(
        builder: (context, constraints) {
          final deltaSeconds = ((_seekMs - _seekStart) / 1000).round();
          return Semantics(
            label: widget.name,
            value: '${_playRequested ? '正在播放' : '已暂停'}，${v.playbackSpeed}倍速',
            child: Stack(
              children: [
                Positioned.fill(
                  child: Listener(
                    onPointerCancel: (_) {
                      _endBoost();
                      if (_seeking) unawaited(_finishSeek(cancel: true));
                      _cancelLevel();
                    },
                    child: GestureDetector(
                      key: const Key('video-gesture-surface'),
                      behavior: HitTestBehavior.opaque,
                      onTap: !widget.interactionsEnabled
                          ? null
                          : () {
                              if (widget.fullscreen) {
                                setState(() => _controls = !_controls);
                                if (_controls) _scheduleHide();
                              } else {
                                _togglePlayback();
                              }
                            },
                      onLongPressStart: !widget.interactionsEnabled
                          ? null
                          : (_) => _startBoost(),
                      onLongPressEnd: (_) => _endBoost(),
                      onLongPressCancel: _endBoost,
                      onHorizontalDragStart: !widget.interactionsEnabled
                          ? null
                          : (_) => _startSeek(),
                      onHorizontalDragUpdate: _moveSeek,
                      onHorizontalDragEnd: (_) => unawaited(_finishSeek()),
                      onHorizontalDragCancel: () =>
                          unawaited(_finishSeek(cancel: true)),
                      onVerticalDragStart: widget.fullscreen
                          ? _startLevel
                          : null,
                      onVerticalDragUpdate: widget.fullscreen
                          ? _moveLevel
                          : null,
                      onVerticalDragEnd: widget.fullscreen
                          ? (_) => _finishLevel()
                          : null,
                      onVerticalDragCancel: widget.fullscreen
                          ? _cancelLevel
                          : null,
                      child: Center(
                        child: AspectRatio(
                          aspectRatio: v.aspectRatio,
                          child: VideoPlayer(
                            controller,
                            key: const Key('actual-video'),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
                if (widget.inlineControls &&
                    !widget.fullscreen &&
                    !_playRequested &&
                    constraints.maxHeight >= 96)
                  Positioned.fill(
                    child: Center(
                      child: IconButton(
                        key: const Key('inline-play'),
                        tooltip: '播放视频',
                        style: IconButton.styleFrom(
                          backgroundColor: const Color(
                            0xff141914,
                          ).withValues(alpha: .58),
                          foregroundColor: Colors.white,
                          side: BorderSide(
                            color: Colors.white.withValues(alpha: .22),
                          ),
                          minimumSize: const Size(60, 60),
                          shape: const CircleBorder(),
                        ),
                        onPressed: widget.interactionsEnabled
                            ? _togglePlayback
                            : null,
                        icon: const PaperIcon(
                          PaperGlyph.play,
                          size: 28,
                          color: Colors.white,
                        ),
                      ),
                    ),
                  ),
                if (_seeking)
                  Positioned(
                    bottom: constraints.maxHeight < 300 ? 44 : 84,
                    left: 0,
                    right: 0,
                    child: IgnorePointer(
                      child: Center(
                        child: Container(
                          key: const Key('seek-preview-pill'),
                          padding: const EdgeInsets.symmetric(
                            horizontal: 14,
                            vertical: 7,
                          ),
                          decoration: BoxDecoration(
                            color: const Color(
                              0xff141914,
                            ).withValues(alpha: .76),
                            borderRadius: BorderRadius.circular(20),
                            border: Border.all(
                              color: Colors.white.withValues(alpha: .14),
                            ),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Text(
                                '${timeLabel(position)} / ${timeLabel(v.duration)}',
                                style: const TextStyle(
                                  color: Colors.white,
                                  fontSize: 13,
                                  fontWeight: FontWeight.w500,
                                  fontFeatures: [FontFeature.tabularFigures()],
                                ),
                              ),
                              if (deltaSeconds != 0) ...[
                                const SizedBox(width: 8),
                                Text(
                                  '${deltaSeconds > 0 ? '+' : ''}${deltaSeconds}s',
                                  style: const TextStyle(
                                    color: Color(0xffb9cba9),
                                    fontSize: 12,
                                    fontWeight: FontWeight.w600,
                                    fontFeatures: [
                                      FontFeature.tabularFigures(),
                                    ],
                                  ),
                                ),
                              ],
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                if (widget.footer != null)
                  Positioned(
                    left: 16,
                    right: widget.onFullscreen == null ? 16 : 82,
                    bottom: _controls ? 62 : 28,
                    child: widget.footer!,
                  ),
                if (_previousSpeed != null || _feedback != null)
                  Positioned(
                    top: widget.fullscreen ? 60 : 62,
                    left: 0,
                    right: 0,
                    child: IgnorePointer(
                      child: Center(
                        child: Container(
                          key: Key(
                            _previousSpeed != null
                                ? 'hold-speed-hint'
                                : 'device-level-hint',
                          ),
                          padding: const EdgeInsets.symmetric(
                            horizontal: 14,
                            vertical: 8,
                          ),
                          decoration: BoxDecoration(
                            color: Colors.black.withValues(alpha: .55),
                            borderRadius: BorderRadius.circular(20),
                          ),
                          child: Text(
                            _previousSpeed != null ? '2× 快进中' : _feedback!,
                            style: const TextStyle(
                              color: Colors.white,
                              fontSize: 13,
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                if (widget.onFullscreen != null)
                  Positioned(
                    left: widget.inlineControls ? 12 : null,
                    right: widget.inlineControls ? null : 12,
                    bottom: widget.inlineControls
                        ? (widget.hideInlineTime ? 14 : (_controls ? 34 : 16))
                        : (_controls ? 66 : 32),
                    child: FilledButton.tonalIcon(
                      style: FilledButton.styleFrom(
                        backgroundColor: widget.inlineControls
                            ? const Color(0xff141914).withValues(alpha: .54)
                            : Paper.of(
                                context,
                              ).background.withValues(alpha: .9),
                        foregroundColor: widget.inlineControls
                            ? Colors.white.withValues(alpha: .92)
                            : Paper.of(context).ink,
                        side: widget.inlineControls
                            ? BorderSide(
                                color: Colors.white.withValues(alpha: .16),
                              )
                            : null,
                        shape: const StadiumBorder(),
                        minimumSize: const Size(74, 34),
                        padding: const EdgeInsets.symmetric(horizontal: 12),
                        textStyle: const TextStyle(fontSize: 12),
                      ),
                      onPressed: widget.interactionsEnabled
                          ? widget.onFullscreen
                          : null,
                      icon: const Icon(Icons.fullscreen, size: 17),
                      label: Text(widget.inlineControls ? '横向全屏' : '横屏'),
                    ),
                  ),
                if (widget.fullscreen)
                  Positioned(
                    top: 6,
                    left: 8,
                    right: 12,
                    child: SafeArea(
                      bottom: false,
                      child: IgnorePointer(
                        ignoring: !_controls,
                        child: PaperAnimatedOpacity(
                          opacity: _controls ? 1 : 0,
                          duration: MediaLayout.motion(context, 160),
                          child: Row(
                            children: [
                              IconButton(
                                key: const Key('fullscreen-exit'),
                                tooltip: '退出全屏',
                                onPressed: widget.onExit,
                                style: IconButton.styleFrom(
                                  backgroundColor: Colors.transparent,
                                  foregroundColor: Colors.white,
                                ),
                                icon: const Icon(
                                  Icons.arrow_back_ios_new,
                                  size: 22,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                if (widget.inlineControls && !widget.fullscreen)
                  ..._inlineMinimalProgress(v, position)
                else
                  Positioned(
                    key: const Key('playback-controls-layer'),
                    left: 0,
                    right: 0,
                    bottom: 0,
                    height: _controls ? 56 : 26,
                    child: GestureDetector(
                      key: const Key('video-progress-touch'),
                      behavior: HitTestBehavior.opaque,
                      onHorizontalDragStart: !widget.interactionsEnabled
                          ? null
                          : (_) => _startSeek(),
                      onHorizontalDragUpdate: (d) => _moveSeek(d, track: true),
                      onHorizontalDragEnd: (_) => unawaited(_finishSeek()),
                      onHorizontalDragCancel: () =>
                          unawaited(_finishSeek(cancel: true)),
                      child: ClipRect(
                        child: OverflowBox(
                          alignment: Alignment.bottomCenter,
                          minHeight: 56,
                          maxHeight: 56,
                          child: IgnorePointer(
                            ignoring: !_controls,
                            child: PaperAnimatedOpacity(
                              opacity: _controls ? 1 : 0,
                              duration: MediaLayout.motion(context, 160),
                              child: Container(
                                key: const Key('playback-controls'),
                                decoration: const BoxDecoration(
                                  gradient: LinearGradient(
                                    begin: Alignment.topCenter,
                                    end: Alignment.bottomCenter,
                                    colors: [
                                      Colors.transparent,
                                      Color(0x75000000),
                                    ],
                                  ),
                                ),
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 12,
                                ),
                                child: Column(
                                  children: [
                                    SizedBox(
                                      height: 28,
                                      child: Row(
                                        children: [
                                          if (widget.fullscreen ||
                                              widget.inlineControls)
                                            IconButton(
                                              tooltip: _playRequested
                                                  ? '暂停'
                                                  : '播放',
                                              constraints: const BoxConstraints(
                                                minWidth: 30,
                                                minHeight: 28,
                                              ),
                                              padding: EdgeInsets.zero,
                                              onPressed: () {
                                                _togglePlayback();
                                                _scheduleHide();
                                              },
                                              icon: Icon(
                                                _playRequested
                                                    ? Icons.pause
                                                    : Icons.play_arrow,
                                                color: Colors.white,
                                                size: 20,
                                              ),
                                            ),
                                          Expanded(
                                            child: Text(
                                              '${timeLabel(position)} / ${timeLabel(v.duration)}',
                                              key: const Key('playback-time'),
                                              style: const TextStyle(
                                                color: Colors.white,
                                                fontSize: 12,
                                              ),
                                            ),
                                          ),
                                          PaperMenuButton<double>(
                                            tooltip: '播放速度',
                                            initialValue: v.playbackSpeed,
                                            onOpened: () =>
                                                _hideTimer?.cancel(),
                                            onCanceled: _scheduleHide,
                                            onSelected: (speed) {
                                              widget.onSpeedChanged?.call(
                                                speed,
                                              );
                                              _setSpeed(speed);
                                              _scheduleHide();
                                            },
                                            itemBuilder: (_) =>
                                                [.5, 1.0, 1.5, 2.0]
                                                    .map(
                                                      (speed) => PopupMenuItem(
                                                        value: speed,
                                                        child: Text('$speed×'),
                                                      ),
                                                    )
                                                    .toList(),
                                            child: Padding(
                                              padding:
                                                  const EdgeInsets.symmetric(
                                                    horizontal: 8,
                                                  ),
                                              child: Text(
                                                '${v.playbackSpeed}×',
                                                style: const TextStyle(
                                                  color: Colors.white,
                                                  fontSize: 12,
                                                ),
                                              ),
                                            ),
                                          ),
                                        ],
                                      ),
                                    ),
                                    SizedBox(
                                      height: 28,
                                      child: SliderTheme(
                                        data: SliderTheme.of(context).copyWith(
                                          trackHeight: 2,
                                          thumbShape:
                                              const RoundSliderThumbShape(
                                                enabledThumbRadius: 4,
                                              ),
                                          overlayShape:
                                              const RoundSliderOverlayShape(
                                                overlayRadius: 8,
                                              ),
                                        ),
                                        child: IgnorePointer(
                                          child: Slider(
                                            key: const Key('video-progress'),
                                            activeColor: Colors.white,
                                            inactiveColor: Colors.white38,
                                            min: 0,
                                            max: v.duration.inMilliseconds > 0
                                                ? v.duration.inMilliseconds
                                                      .toDouble()
                                                : 1,
                                            value: position.inMilliseconds
                                                .toDouble()
                                                .clamp(
                                                  0,
                                                  v.duration.inMilliseconds > 0
                                                      ? v
                                                            .duration
                                                            .inMilliseconds
                                                            .toDouble()
                                                      : 1,
                                                ),
                                            onChangeStart: (_) => _startSeek(),
                                            onChanged: (value) {
                                              if (_seeking) {
                                                setState(() => _seekMs = value);
                                              } else {
                                                unawaited(
                                                  controller.seekTo(
                                                    Duration(
                                                      milliseconds: value
                                                          .round(),
                                                    ),
                                                  ),
                                                );
                                              }
                                            },
                                            onChangeEnd: (_) =>
                                                unawaited(_finishSeek()),
                                          ),
                                        ),
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          );
        },
      );
    },
  );
}
