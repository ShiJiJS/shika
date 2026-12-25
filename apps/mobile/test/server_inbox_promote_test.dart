import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:shika/library/credentials.dart';
import 'package:shika/library/models.dart';
import 'package:shika/library/server_repository.dart';

void main() {
  test(
    'ServerLibraryRepository submits video/pack promote tasks and polls receipts',
    () async {
      final calls = <({String method, String path, Map<String, dynamic> body})>[];
      var supported = true;
      var pollCount = 0;
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));

      server.listen((request) async {
        final path = request.uri.path;
        Map<String, dynamic> body = const {};
        if (request.method == 'POST') {
          final raw = await utf8.decoder.bind(request).join();
          if (raw.isNotEmpty) {
            body = Map<String, dynamic>.from(jsonDecode(raw) as Map);
          }
        }
        calls.add((method: request.method, path: path, body: body));

        Object response;
        if (path == '/api/v1/info') {
          response = {
            'api_version': 1,
            'server_id': 'promote-fixture',
            'capabilities': [
              'typed_roots',
              'root_zones',
              if (supported) 'inbox_promote',
              'image_packs',
            ],
          };
        } else if (path == '/api/v1/library-state') {
          response = {'ready': true, 'scanning': false, 'status': 'idle'};
        } else if (path == '/api/v1/roots') {
          response = {'items': []};
        } else if (path == '/api/v1/playback') {
          response = {
            'id': 'round-1',
            'order': 'sequential',
            'scope': {'tag_ids': []},
            'position': 0,
            'total': 0,
            'revision': 0,
            'finished': true,
            'current': null,
            'window': [],
          };
        } else if (path == '/api/v1/videos' ||
            path == '/api/v1/trash' ||
            path == '/api/v1/tags') {
          response = {'items': [], 'total': 0, 'offset': 0, 'limit': 24};
        } else if (path == '/api/v1/inbox/promote-videos') {
          request.response.statusCode = 202;
          response = {
            'id': 'task-v1',
            'kind': 'inbox_promote_videos',
            'status': 'queued',
            'phase': 'queued',
            'target_root_id': body['target_root_id'],
            'total': 2,
            'processed': 0,
            'succeeded': 0,
            'failed': 0,
            'conflicts': 0,
            'error': null,
            'items': [
              {
                'id': 'v1',
                'name': 'a.mp4',
                'source_path': '/inbox/真人/a.mp4',
                'destination_path': '/lib/真人/a.mp4',
                'outcome': 'pending',
                'error': null,
              },
              {
                'id': 'v2',
                'name': 'b.mp4',
                'source_path': '/inbox/真人/b.mp4',
                'destination_path': '/lib/真人/b.mp4',
                'outcome': 'pending',
                'error': null,
              },
            ],
          };
        } else if (path == '/api/v1/inbox/promote-packs') {
          request.response.statusCode = 202;
          response = {
            'id': 'task-p1',
            'kind': 'inbox_promote_packs',
            'status': 'completed',
            'phase': 'completed',
            'target_root_id': body['target_root_id'],
            'total': 1,
            'processed': 1,
            'succeeded': 1,
            'failed': 0,
            'conflicts': 0,
            'error': null,
            'items': [
              {
                'id': 'p1',
                'name': '套图A',
                'source_path': '/inbox-packs/套图A',
                'destination_path': '/lib-packs/新名',
                'outcome': 'succeeded',
                'error': null,
              },
            ],
          };
        } else if (path == '/api/v1/inbox/promote-requests/req-v1') {
          pollCount++;
          response = pollCount == 1
              ? {
                  'id': 'task-v1',
                  'kind': 'inbox_promote_videos',
                  'status': 'running',
                  'phase': 'promoting',
                  'target_root_id': 'lib-v',
                  'total': 2,
                  'processed': 1,
                  'succeeded': 1,
                  'failed': 0,
                  'conflicts': 0,
                  'error': null,
                  'items': [],
                }
              : {
                  'id': 'task-v1',
                  'kind': 'inbox_promote_videos',
                  'status': 'completed',
                  'phase': 'completed',
                  'target_root_id': 'lib-v',
                  'total': 2,
                  'processed': 2,
                  'succeeded': 1,
                  'failed': 1,
                  'conflicts': 1,
                  'error': null,
                  'items': [
                    {
                      'id': 'v1',
                      'name': 'a.mp4',
                      'source_path': '/inbox/真人/a.mp4',
                      'destination_path': '/lib/真人/a.mp4',
                      'outcome': 'succeeded',
                      'error': null,
                    },
                    {
                      'id': 'v2',
                      'name': 'b.mp4',
                      'source_path': '/inbox/真人/b.mp4',
                      'destination_path': '/lib/真人/b.mp4',
                      'outcome': 'conflict',
                      'error': 'destination_exists',
                    },
                  ],
                };
        } else {
          response = {'items': [], 'total': 0};
        }
        request.response.headers.contentType = ContentType.json;
        request.response.write(jsonEncode(response));
        await request.response.close();
      });

      final credentials = MemoryCredentialStore();
      await credentials.save(
        ConnectionCredentials(
          endpoint: Uri.parse('http://127.0.0.1:${server.port}'),
          token: 'test-only',
          serverId: 'promote-fixture',
          expiresAt: DateTime.now().add(const Duration(days: 1)),
        ),
      );
      final repo = ServerLibraryRepository(credentials);
      addTearDown(repo.dispose);
      await repo.initialize();

      final videoTask = await repo.submitInboxPromote(
        kind: MediaKind.video,
        ids: {'v1', 'v2'},
        targetRootId: 'lib-v',
        preserveSubpath: true,
        targetSubpath: '真人/作者A',
        requestId: 'req-v1',
      );
      expect(videoTask.active, isTrue);
      expect(videoTask.total, 2);

      final submitCall = calls.firstWhere(
        (c) => c.path == '/api/v1/inbox/promote-videos',
      );
      expect(submitCall.body['request_id'], 'req-v1');
      expect(submitCall.body['video_ids'], ['v1', 'v2']);
      expect(submitCall.body['target_root_id'], 'lib-v');
      expect(submitCall.body['preserve_subpath'], isTrue);
      expect(submitCall.body['target_subpath'], '真人/作者A');

      final running = await repo.readInboxPromote('req-v1');
      expect(running.active, isTrue);
      expect(running.processed, 1);

      final finished = await repo.readInboxPromote('req-v1');
      expect(finished.done, isTrue);
      expect(finished.hasIssues, isTrue);
      expect(finished.succeeded, 1);
      expect(finished.conflicts, 1);
      expect(finished.items[1].conflicted, isTrue);
      expect(finished.items[1].error, 'destination_exists');

      final packTask = await repo.submitInboxPromote(
        kind: MediaKind.pack,
        ids: {'p1'},
        targetRootId: 'lib-p',
        preserveSubpath: false,
        targetSubpath: '新名',
        requestId: 'req-p1',
      );
      expect(packTask.done, isTrue);
      expect(packTask.hasIssues, isFalse);
      final packCall = calls.firstWhere(
        (c) => c.path == '/api/v1/inbox/promote-packs',
      );
      expect(packCall.body['pack_ids'], ['p1']);
      expect(packCall.body['target_subpath'], '新名');

      // Unsupported server rejects promotion clearly.
      supported = false;
      final legacyRepo = ServerLibraryRepository(credentials);
      addTearDown(legacyRepo.dispose);
      await legacyRepo.initialize();
      await expectLater(
        legacyRepo.submitInboxPromote(
          kind: MediaKind.video,
          ids: {'v1'},
          targetRootId: 'lib-v',
          requestId: 'req-legacy',
        ),
        throwsA(isA<LibraryFailure>()),
      );
      await expectLater(
        legacyRepo.readInboxPromote('req-legacy'),
        throwsA(isA<LibraryFailure>()),
      );
    },
  );
}
