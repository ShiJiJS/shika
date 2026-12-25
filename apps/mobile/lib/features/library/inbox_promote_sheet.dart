import 'dart:async';

import 'package:flutter/material.dart';

import '../../library/models.dart';
import '../../library/repository.dart';
import '../../ui/media_layout.dart';
import '../../ui/paper.dart';
import '../../ui/paper_form.dart';

String _promoteErrorText(String? code) => switch (code) {
  'destination_exists' => '主库目标位置已存在同名文件或目录',
  'source_missing' => '待筛选区原文件不存在',
  'source_changed' => '源文件仍在变化，未执行移动',
  'copy_verification_failed' => '跨盘复制校验失败，原文件已保留',
  'invalid_source_zone' => '只能移入待筛选区的内容',
  'symlink_not_allowed' => '目录包含符号链接，未执行移动',
  'unsupported_entry' => '目录包含不支持的文件，未执行移动',
  'io_error' => '文件读写失败，请检查权限或磁盘空间',
  _ => '移动失败',
};

class InboxPromoteSheet extends StatefulWidget {
  const InboxPromoteSheet({
    super.key,
    required this.repository,
    required this.kind,
    this.ids,
    this.folderPath,
    this.samplePaths = const [],
    required this.count,
    this.pollInterval = const Duration(milliseconds: 300),
  });

  final LibraryRepository repository;
  final MediaKind kind;
  final Set<String>? ids;
  final String? folderPath;
  final List<String> samplePaths;
  final int count;
  final Duration pollInterval;

  @override
  State<InboxPromoteSheet> createState() => _InboxPromoteSheetState();
}

class _InboxPromoteSheetState extends State<InboxPromoteSheet> {
  late final Object _connection = widget.repository.connectionIdentity;
  late final List<MediaRoot> _targets = widget.repository.snapshot.roots
      .where(
        (r) =>
            r.zone == LibraryZone.library &&
            r.kind == widget.kind &&
            r.enabled &&
            r.available,
      )
      .toList();
  late String? _targetRootId = _targets.firstOrNull?.id;
  bool _preserveSubpath = true;
  final _targetSubpath = TextEditingController();
  final _errorAnchor = GlobalKey();
  bool _submitting = false;
  String _error = '';
  InboxPromoteTask? _task;
  String? _requestId;
  String? _requestSignature;

  bool get _isPack => widget.kind == MediaKind.pack;
  String get _unitLabel => _isPack ? '图包' : '视频';

  MediaRoot? get _selectedTarget =>
      _targets.where((r) => r.id == _targetRootId).firstOrNull;

  @override
  void initState() {
    super.initState();
    _targetSubpath.addListener(() {
      if (mounted) setState(() {});
    });
  }

  @override
  void dispose() {
    _targetSubpath.dispose();
    super.dispose();
  }

  void _reportError(String message) {
    setState(() => _error = message);
    revealFormError(_errorAnchor);
  }

  String _previewPath() {
    final target = _selectedTarget;
    if (target == null) return '';
    final targetRootPath = target.path.replaceAll(RegExp(r'/+$'), '');
    final rawCustom = _targetSubpath.text.trim();
    final custom = rawCustom
        .replaceAll(RegExp(r'^/+'), '')
        .replaceAll(RegExp(r'/+$'), '');
    final sample = widget.samplePaths.firstOrNull;
    if (sample == null || sample.isEmpty) {
      if (_isPack) {
        if (custom.isNotEmpty && widget.count == 1) {
          return '$targetRootPath/$custom';
        }
        return '$targetRootPath/<图包文件夹>';
      }
      if (custom.isNotEmpty) {
        return '$targetRootPath/$custom/<文件名>';
      }
      return _preserveSubpath
          ? '$targetRootPath/<原相对路径>'
          : '$targetRootPath/<文件名>';
    }
    final name = basename(sample);
    String path;
    if (_isPack) {
      path = custom.isNotEmpty && widget.count == 1
          ? '$targetRootPath/$custom'
          : '$targetRootPath/$name';
    } else if (custom.isNotEmpty) {
      path = '$targetRootPath/$custom/$name';
    } else if (_preserveSubpath) {
      final srcRoot = widget.repository.snapshot.roots
          .where(
            (r) =>
                r.zone == LibraryZone.inbox &&
                r.kind == widget.kind &&
                under(sample, r.path),
          )
          .firstOrNull;
      if (srcRoot != null) {
        final rootPath = srcRoot.path.replaceAll(RegExp(r'/+$'), '');
        final rel = sample.substring(rootPath.length);
        path = '$targetRootPath${rel.startsWith('/') ? rel : '/$rel'}';
      } else {
        path = '$targetRootPath/$name';
      }
    } else {
      path = '$targetRootPath/$name';
    }
    return widget.count > 1 ? '$path 等共 ${widget.count} 个$_unitLabel' : path;
  }

  String _signature() => [
    _targetRootId ?? '',
    _preserveSubpath ? '1' : '0',
    _isPack && widget.count > 1 ? '' : _targetSubpath.text.trim(),
  ].join('|');

  Future<void> _submit() async {
    if (_submitting) return;
    if (!identical(_connection, widget.repository.connectionIdentity)) {
      _reportError('服务连接已变化，请关闭后重新操作');
      return;
    }
    final targetId = _targetRootId;
    if (targetId == null || targetId.isEmpty) {
      _reportError('请选择目标主库目录');
      return;
    }
    final sig = _signature();
    if (_requestId == null || _requestSignature != sig) {
      _requestSignature = sig;
      _requestId = 'promote-${DateTime.now().microsecondsSinceEpoch}';
    }
    final requestId = _requestId!;
    final customSubpath = _isPack && widget.count > 1
        ? null
        : _targetSubpath.text.trim();
    FocusScope.of(context).unfocus();
    setState(() {
      _submitting = true;
      _error = '';
    });
    try {
      var task = await widget.repository.submitInboxPromote(
        kind: widget.kind,
        ids: widget.ids,
        folderPath: widget.folderPath,
        targetRootId: targetId,
        preserveSubpath: _isPack ? false : _preserveSubpath,
        targetSubpath: customSubpath == null || customSubpath.isEmpty
            ? null
            : customSubpath,
        requestId: requestId,
      );
      if (!mounted ||
          !identical(_connection, widget.repository.connectionIdentity)) {
        return;
      }
      setState(() => _task = task);
      while (task.active) {
        await Future<void>.delayed(widget.pollInterval);
        if (!mounted ||
            !identical(_connection, widget.repository.connectionIdentity)) {
          return;
        }
        task = await widget.repository.readInboxPromote(requestId);
        if (!mounted ||
            !identical(_connection, widget.repository.connectionIdentity)) {
          return;
        }
        setState(() => _task = task);
      }
      if (!task.hasIssues) {
        Navigator.pop(context, task);
        return;
      }
      setState(() => _submitting = false);
    } catch (failure) {
      if (!mounted) return;
      setState(() => _submitting = false);
      _reportError(failure.toString());
    }
  }

  Widget _buildSummary(BuildContext context, InboxPromoteTask task) {
    final p = Paper.of(context);
    final problems = task.items.where((item) => !item.succeeded).toList();
    final visibleProblems = problems.take(20).toList();
    return SheetFrame(
      title: '移入结果',
      footer: Row(
        mainAxisAlignment: MainAxisAlignment.end,
        children: [
          FilledButton(
            key: const Key('promote-done'),
            onPressed: () => Navigator.pop(context, task),
            child: const Text('完成'),
          ),
        ],
      ),
      children: [
        Container(
          key: const Key('promote-result-summary'),
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            color: p.soft,
            borderRadius: BorderRadius.circular(8),
            border: Border.all(color: p.line),
          ),
          child: Text(
            '成功 ${task.succeeded} 个'
            '${task.conflicts > 0 ? ' · 重名冲突 ${task.conflicts} 个' : ''}'
            '${task.failed - task.conflicts > 0 ? ' · 失败 ${task.failed - task.conflicts} 个' : ''}',
            style: TextStyle(fontSize: 15, color: p.ink),
          ),
        ),
        if (visibleProblems.isNotEmpty) ...[
          const SizedBox(height: 14),
          Text('未移动的项目（原文件仍保留在待筛选区）：', style: TextStyle(fontSize: 13, color: p.muted)),
          const SizedBox(height: 8),
          for (final item in visibleProblems)
            Padding(
              padding: const EdgeInsets.only(bottom: 10),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    item.name.isEmpty ? item.id : item.name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 14, color: p.ink),
                  ),
                  Text(
                    _promoteErrorText(item.error),
                    style: TextStyle(fontSize: 12, color: p.danger),
                  ),
                ],
              ),
            ),
          if (problems.length > visibleProblems.length)
            note('其余 ${problems.length - visibleProblems.length} 项未展开显示'),
        ] else if (task.error != null) ...[
          const SizedBox(height: 12),
          note(_promoteErrorText(task.error)),
        ],
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final p = Paper.of(context);
    final finishedTask = _task;
    if (finishedTask != null && finishedTask.done && finishedTask.hasIssues) {
      return _buildSummary(context, finishedTask);
    }
    if (_targets.isEmpty) {
      return SheetFrame(
        title: '移入主库',
        footer: Row(
          mainAxisAlignment: MainAxisAlignment.end,
          children: [
            FilledButton(
              key: const Key('promote-close'),
              onPressed: () => Navigator.pop(context),
              child: const Text('关闭'),
            ),
          ],
        ),
        children: [
          note('当前没有可用的主库$_unitLabel目录，请先在设置中确认主库目录已启用。'),
        ],
      );
    }

    final preview = _previewPath();
    final activeTask = _task;
    return SheetFrame(
      title: '移入主库（${widget.count} 个$_unitLabel）',
      footer: Row(
        mainAxisAlignment: MainAxisAlignment.end,
        children: [
          TextButton(
            onPressed: _submitting ? null : () => Navigator.pop(context),
            child: const Text('取消'),
          ),
          const SizedBox(width: 8),
          FilledButton(
            key: const Key('promote-confirm'),
            onPressed: _submitting ? null : _submit,
            child: Text(_submitting ? '正在移入…' : '确认移入主库'),
          ),
        ],
      ),
      children: [
        PaperSettingRow(
          label: '目标主库目录',
          child: PaperDropdownButtonFormField<String>(
            key: const Key('promote-target-root'),
            initialValue: _targetRootId,
            isExpanded: true,
            isDense: false,
            alignment: AlignmentDirectional.centerEnd,
            decoration: PaperSettingRow.decoration,
            items: [
              for (final root in _targets)
                DropdownMenuItem(
                  key: Key('promote-target-root-${root.id}'),
                  value: root.id,
                  child: Text(root.name),
                ),
            ],
            onChanged: _submitting
                ? null
                : (value) {
                    if (value != null) {
                      FocusScope.of(context).unfocus();
                      setState(() => _targetRootId = value);
                    }
                  },
          ),
        ),
        if (!_isPack) ...[
          const SizedBox(height: 8),
          InkWell(
            onTap: _submitting
                ? null
                : () => setState(() => _preserveSubpath = !_preserveSubpath),
            child: Row(
              children: [
                PaperCheckbox(
                  key: const Key('promote-preserve-subpath'),
                  value: _preserveSubpath,
                  onChanged: _submitting
                      ? null
                      : (value) =>
                            setState(() => _preserveSubpath = value ?? true),
                ),
                const Expanded(
                  child: Text('保留待筛选区子目录结构', style: TextStyle(fontSize: 14)),
                ),
              ],
            ),
          ),
          SizedBox(height: MediaLayout.largeText(context) ? 18 : 12),
          PaperField(
            label: '自定义目标子目录（选填）',
            child: TextField(
              key: const Key('promote-target-subpath'),
              controller: _targetSubpath,
              enabled: !_submitting,
              decoration: const InputDecoration(
                hintText: '留空按上方规则，例如：真人/作者A',
              ),
            ),
          ),
        ] else if (widget.count == 1) ...[
          SizedBox(height: MediaLayout.largeText(context) ? 18 : 12),
          PaperField(
            label: '目标文件夹名（选填，留空保持原名）',
            child: TextField(
              key: const Key('promote-target-subpath'),
              controller: _targetSubpath,
              enabled: !_submitting,
            ),
          ),
        ],
        if (preview.isNotEmpty) ...[
          SizedBox(height: MediaLayout.largeText(context) ? 18 : 14),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: p.soft,
              borderRadius: BorderRadius.circular(8),
              border: Border.all(color: p.line),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '目标位置预览',
                  style: TextStyle(fontSize: 12, color: p.muted),
                ),
                const SizedBox(height: 4),
                SelectableText(
                  preview,
                  key: const Key('promote-path-preview'),
                  style: TextStyle(fontSize: 13, color: p.ink),
                ),
              ],
            ),
          ),
        ],
        if (_submitting && activeTask != null) ...[
          const SizedBox(height: 16),
          Row(
            children: [
              const SizedBox(
                width: 18,
                height: 18,
                child: PaperCircularProgressIndicator(),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  '正在移入主库（${activeTask.processed} / ${activeTask.total}）…',
                  style: TextStyle(fontSize: 13, color: p.olive),
                ),
              ),
            ],
          ),
        ],
        if (_error.isNotEmpty) ...[
          const SizedBox(height: 12),
          Container(
            key: _errorAnchor,
            child: Text(
              _error,
              style: TextStyle(fontSize: 13, color: p.danger),
            ),
          ),
        ],
      ],
    );
  }
}
