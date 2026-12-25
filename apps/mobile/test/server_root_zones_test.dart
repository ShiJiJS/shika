import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:shika/library/credentials.dart';
import 'package:shika/library/models.dart';
import 'package:shika/library/repository.dart';
import 'package:shika/library/server_repository.dart';

void main() {
  test(
    'ServerLibraryRepository omits zone in library and sends zone=inbox in inbox',
    () async {
      final queries = <String, Map<String, String>>{};
      final bodies = <String, Map<String, dynamic>>{};
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));

      server.listen((request) async {
        final path = request.uri.path;
        queries['${request.method} $path'] = request.uri.queryParameters;
        Map<String, dynamic> body = const {};
        if (request.method == 'POST') {
          final raw = await utf8.decoder.bind(request).join();
          if (raw.isNotEmpty) {
            body = Map<String, dynamic>.from(jsonDecode(raw) as Map);
            bodies['${request.method} $path'] = body;
          }
        }
        Object response;
        if (path == '/api/v1/info') {
          response = {
            'api_version': 1,
            'server_id': 'zone-fixture',
            'capabilities': [
              'typed_roots',
              'root_zones',
              'inbox_promote',
              'media_catalog_counts',
              'image_packs',
              'pack_tags',
              'pack_logical_trash',
              'pack_reading_sessions',
              'catalog_selection',
              'fixed_video_sessions',
              'versioned_video_queue',
              'video_entry_anchors',
            ],
          };
        } else if (path == '/api/v1/library-state') {
          response = {
            'ready': true,
            'scanning': false,
            'status': 'idle',
            'zones': {
              'library': {
                'media': {
                  'video': {'indexed': 2},
                  'pack': {'indexed': 1},
                },
              },
              'inbox': {
                'media': {
                  'video': {'indexed': 3},
                  'pack': {'indexed': 4},
                },
              },
            },
          };
        } else if (path == '/api/v1/roots') {
          response = {
            'items': [
              {
                'id': 'r-lib',
                'name': '主库',
                'path': '/lib',
                'directory_id': 'd-lib',
                'available': true,
                'kind': 'video',
                'zone': 'library',
                'enabled': true,
                'error': null,
                'last_scan': null,
              },
              {
                'id': 'r-in',
                'name': '待筛选',
                'path': '/inbox',
                'directory_id': 'd-in',
                'available': true,
                'kind': 'video',
                'zone': 'inbox',
                'enabled': true,
                'error': null,
                'last_scan': null,
              },
            ],
          };
        } else if (path == '/api/v1/videos' ||
            path == '/api/v1/trash' ||
            path == '/api/v1/packs' ||
            path == '/api/v1/pack-trash' ||
            path == '/api/v1/tags' ||
            path == '/api/v1/pack-tags') {
          final q = request.uri.queryParameters;
          response = {
            'items': [],
            'total': 0,
            'offset': int.tryParse(q['offset'] ?? '') ?? 0,
            'limit': int.tryParse(q['limit'] ?? '') ?? 24,
          };
        } else if (path == '/api/v1/packs/selection') {
          response = {'kind': 'pack', 'ids': [], 'total': 0};
        } else if (path == '/api/v1/pack-trash/selection') {
          response = {'kind': 'pack-trash', 'ids': [], 'total': 0};
        } else if (path == '/api/v1/rounds' && request.method == 'POST') {
          response = {
            'id': 'round-1',
            'order': body['order'] ?? 'sequential',
            'scope': body['scope'] ?? {'tag_ids': []},
            'position': 0,
            'total': 0,
            'revision': 1,
            'finished': true,
            'current': null,
            'window': [],
          };
        } else if (path == '/api/v1/playback' ||
            path == '/api/v1/rounds/current') {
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
        } else if (path == '/api/v1/pack-sessions' &&
            request.method == 'POST') {
          response = {
            'id': 'pack-session-1',
            'revision': 1,
            'candidate_count': 0,
            'available_count': 0,
            'cursor': null,
            'finished': true,
            'scope': body['scope'] ?? {},
            'source': {'kind': 'library', 'sort': 'name'},
            'order': 'sequential',
            'current': null,
            'resume': null,
            'previous': null,
            'next': null,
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
          serverId: 'zone-fixture',
          expiresAt: DateTime.now().add(const Duration(days: 1)),
        ),
      );
      final repo = ServerLibraryRepository(credentials);
      addTearDown(repo.dispose);
      await repo.initialize();

      Future<void> exerciseEndpoints() async {
        queries.clear();
        bodies.clear();
        await repo.loadVideos();
        await repo.loadPacks(PackQuery());
        await repo.selectPackIds(PackQuery());
        await repo.loadVideoTags();
        await repo.loadPackTags();
        await repo.loadTrash();
        final packTrash = repo.createPackTrash();
        await packTrash.page();
        await packTrash.select('');
        packTrash.dispose();
        await repo.setScope(VideoQuery());
        final reading = repo.createPackReader();
        await reading.submit(
          CreatePackReading(
            'req-${repo.zone.name}',
            PackReadingEntry(PackQuery()),
          ),
        );
        reading.dispose();
      }

      // Default library zone omits zone everywhere.
      expect(repo.zone, LibraryZone.library);
      await exerciseEndpoints();
      for (final endpoint in [
        'GET /api/v1/videos',
        'GET /api/v1/packs',
        'GET /api/v1/packs/selection',
        'GET /api/v1/tags',
        'GET /api/v1/pack-tags',
        'GET /api/v1/trash',
        'GET /api/v1/pack-trash',
        'GET /api/v1/pack-trash/selection',
      ]) {
        expect(
          queries[endpoint]?.containsKey('zone'),
          isFalse,
          reason: '$endpoint should omit zone in library mode',
        );
      }
      expect(
        (bodies['POST /api/v1/rounds']?['scope'] as Map?)?.containsKey('zone'),
        isFalse,
      );
      expect(
        (bodies['POST /api/v1/pack-sessions']?['scope'] as Map?)?.containsKey(
          'zone',
        ),
        isFalse,
      );

      // Inbox zone includes zone=inbox everywhere.
      repo.setActiveZone(LibraryZone.inbox);
      await Future<void>.delayed(Duration.zero);
      expect(repo.zone, LibraryZone.inbox);
      await exerciseEndpoints();
      for (final endpoint in [
        'GET /api/v1/videos',
        'GET /api/v1/packs',
        'GET /api/v1/packs/selection',
        'GET /api/v1/tags',
        'GET /api/v1/pack-tags',
        'GET /api/v1/trash',
        'GET /api/v1/pack-trash',
        'GET /api/v1/pack-trash/selection',
      ]) {
        expect(
          queries[endpoint]?['zone'],
          'inbox',
          reason: '$endpoint should send zone=inbox in inbox mode',
        );
      }
      expect(
        (bodies['POST /api/v1/rounds']?['scope'] as Map?)?['zone'],
        'inbox',
      );
      expect(
        (bodies['POST /api/v1/pack-sessions']?['scope'] as Map?)?['zone'],
        'inbox',
      );
    },
  );
}
