import 'package:flutter/material.dart';

import '../api/generated/api.dart';
import '../plans/plan_providers.dart';
import '../theme/app_theme.dart';
import 'form_field_frame.dart';

/// 確認質問カード（質問・場所の候補・予定の一覧）。回答を [onSubmit] に渡す。
///
/// 確認が変わったら作り直すこと（`key: ValueKey(clarification.token)`）。
class ClarificationCard extends StatefulWidget {
  const ClarificationCard({
    super.key,
    required this.clarification,
    required this.busy,
    required this.onSubmit,
    this.errorText,
  });

  final Clarification clarification;

  /// 送信中（入力とボタンを無効にする）
  final bool busy;

  /// サーバが返したエラーなど、カードの下に出す文
  final String? errorText;

  final ValueChanged<ClarifyRequest> onSubmit;

  @override
  State<ClarificationCard> createState() => _ClarificationCardState();
}

/// 場所の候補で「ほかの場所を入力」を表す値
const _otherPlace = '';

class _ClarificationCardState extends State<ClarificationCard> {
  /// 質問への回答、または場所の自由入力
  final _answer = TextEditingController();

  /// 場所の候補で選んだ ID（[_otherPlace] は自由入力）
  String? _placeId;

  /// 予定の一覧で選んでいる ID
  late final Set<String> _selected = {
    for (final option in _options)
      if (option.selected ?? false) option.id,
  };

  /// 迎え方（指定の無い予定は「自宅で」）と、場所の入力
  final _at = <String, ClarifyRequestPlacesItemAt>{};
  final _placeText = <String, TextEditingController>{};

  /// 「いったん帰宅する」を選んだ空き（空きの直前の用事の ID）
  final _homeBetween = <String>{};

  /// 画面側の入力チェックのエラー
  String? _error;

  Clarification get _clarification => widget.clarification;
  List<ClarificationOption> get _options => _clarification.options;

  @override
  void dispose() {
    _answer.dispose();
    for (final controller in _placeText.values) {
      controller.dispose();
    }
    super.dispose();
  }

  /// 選んだ用事を開始の順に並べたときの、いったん帰宅できる空き（直前の用事の ID → 次の用事）。
  Map<String, ClarificationOption> _gaps() {
    final timed =
        _options
            .where(
              (o) =>
                  o.group == ClarificationOptionGroup.errand &&
                  _selected.contains(o.id) &&
                  o.startTime != null &&
                  o.endTime != null,
            )
            .toList()
          ..sort((a, b) => a.startTime!.compareTo(b.startTime!));
    final gap = Duration(minutes: _clarification.limits?.gapMinutes ?? 0);
    return {
      for (var i = 0; i + 1 < timed.length; i++)
        if (timed[i + 1].startTime!.difference(timed[i].endTime!) >= gap)
          timed[i].id: timed[i + 1],
    };
  }

  void _submit() {
    final token = _clarification.token;
    final answer = _answer.text.trim();
    ClarifyRequest? request;
    String? error;
    switch (_clarification.kind) {
      case ClarificationKind.question:
        if (answer.isEmpty) {
          error = '回答を入力してください';
        } else {
          request = ClarifyRequest(token: token, answer: answer);
        }
      case ClarificationKind.place:
        final id = _options.isEmpty ? _otherPlace : _placeId;
        if (id != null && id != _otherPlace) {
          request = ClarifyRequest(token: token, selectedIds: [id]);
        } else if (id == _otherPlace && answer.isNotEmpty) {
          request = ClarifyRequest(token: token, answer: answer);
        } else {
          error = '場所を選ぶか、入力してください';
        }
      case ClarificationKind.selection:
        error = _selectionError();
        if (error == null) {
          final chosen = _options.where((o) => _selected.contains(o.id));
          final places = [
            for (final option in chosen)
              if (option.needsPlace ?? false)
                ClarifyRequestPlacesItem(
                  id: option.id,
                  at: _at[option.id] ?? ClarifyRequestPlacesItemAt.home,
                  text: _at[option.id] == ClarifyRequestPlacesItemAt.place
                      ? _placeText[option.id]?.text.trim()
                      : null,
                ),
          ];
          final gaps = _gaps();
          final homeBetween = _homeBetween.where(gaps.containsKey).toList();
          request = ClarifyRequest(
            token: token,
            selectedIds: [for (final option in chosen) option.id],
            places: places.isEmpty ? null : places,
            homeBetween: homeBetween.isEmpty ? null : homeBetween,
          );
        }
    }
    setState(() => _error = error);
    if (request != null) widget.onSubmit(request);
  }

  String? _selectionError() {
    int count(ClarificationOptionGroup group) => _options
        .where((o) => o.group == group && _selected.contains(o.id))
        .length;
    final limits = _clarification.limits;
    final errands = count(ClarificationOptionGroup.errand);
    final stops = count(ClarificationOptionGroup.stop);
    if (limits != null) {
      if (errands > limits.maxErrands) return '用事は${limits.maxErrands}件まで選べます';
      if (stops > limits.maxStops) return '立寄りは${limits.maxStops}件まで選べます';
    }
    final minTotal = limits?.minTotal ?? 1;
    if (errands + stops < minTotal) return '$minTotal件以上選んでください';
    final placeMissing = _selected.any(
      (id) =>
          _at[id] == ClarifyRequestPlacesItemAt.place &&
          (_placeText[id]?.text.trim() ?? '').isEmpty,
    );
    return placeMissing ? '場所を入力してください' : null;
  }

  @override
  Widget build(BuildContext context) {
    final c = _clarification;
    final maxCount = c.maxCount.value as int;
    final error = _error ?? widget.errorText;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              c.question,
              style: const TextStyle(fontWeight: FontWeight.w600),
            ),
            if (c.kind != ClarificationKind.selection) ...[
              const SizedBox(height: 4),
              Text(
                '確認 ${c.count}/$maxCount'
                '${c.count >= maxCount ? '　これが最後の確認です。足りない内容は仮定して計画を作ります' : ''}',
                style: const TextStyle(
                  color: AppColors.textMuted,
                  fontSize: 13,
                ),
              ),
            ],
            const SizedBox(height: 12),
            ...switch (c.kind) {
              ClarificationKind.question => [
                _textField('clarify-answer', _answer, '回答', 500, lines: 3),
              ],
              ClarificationKind.place => _buildPlace(),
              ClarificationKind.selection => _buildSelection(),
            },
            if (error != null) FieldErrorText(error),
            const SizedBox(height: 12),
            FilledButton(
              key: const Key('clarify-submit'),
              onPressed: widget.busy ? null : _submit,
              child: Text(widget.busy ? '送信しています…' : '回答送信'),
            ),
          ],
        ),
      ),
    );
  }

  Widget _textField(
    String key,
    TextEditingController controller,
    String label,
    int maxLength, {
    int lines = 1,
  }) => Semantics(
    label: label,
    child: TextField(
      key: Key(key),
      controller: controller,
      enabled: !widget.busy,
      maxLength: maxLength,
      maxLines: lines,
    ),
  );

  List<Widget> _buildPlace() {
    final free = _clarification.allowFreeText;
    return [
      if (_options.isNotEmpty)
        RadioGroup<String>(
          groupValue: _placeId,
          onChanged: (id) => setState(() => _placeId = id),
          child: Column(
            children: [
              for (final option in _options)
                RadioListTile<String>(
                  key: Key('clarify-place-${option.id}'),
                  value: option.id,
                  enabled: !widget.busy,
                  title: Text(option.label),
                  subtitle: option.detail == null ? null : Text(option.detail!),
                  contentPadding: EdgeInsets.zero,
                  dense: true,
                ),
              if (free)
                RadioListTile<String>(
                  key: const Key('clarify-place-other'),
                  value: _otherPlace,
                  enabled: !widget.busy,
                  title: const Text('ほかの場所を入力'),
                  contentPadding: EdgeInsets.zero,
                  dense: true,
                ),
            ],
          ),
        ),
      if (free && (_options.isEmpty || _placeId == _otherPlace))
        _textField('clarify-place-text', _answer, '場所', 100),
    ];
  }

  List<Widget> _buildSelection() {
    final gaps = _gaps();
    Widget tile(ClarificationOption option) {
      final start = option.startTime;
      final end = option.endTime;
      final details = [
        if (start != null)
          end == null ? hhmm(start) : '${hhmm(start)}–${hhmm(end)}',
        ?option.detail,
        ?switch (option.source) {
          ClarificationOptionSource.input => '入力',
          ClarificationOptionSource.calendar => 'カレンダー',
          ClarificationOptionSource.routine => 'ルーティン',
          null => null,
        },
      ];
      return CheckboxListTile(
        key: Key('clarify-select-${option.id}'),
        value: _selected.contains(option.id),
        enabled: !widget.busy,
        onChanged: (on) => setState(
          () => on ?? false
              ? _selected.add(option.id)
              : _selected.remove(option.id),
        ),
        title: Text(option.label),
        subtitle: details.isEmpty ? null : Text(details.join('・')),
        controlAffinity: ListTileControlAffinity.leading,
        contentPadding: EdgeInsets.zero,
        dense: true,
      );
    }

    List<ClarificationOption> of(ClarificationOptionGroup group) =>
        _options.where((o) => o.group == group).toList();
    final stops = of(ClarificationOptionGroup.stop);
    return [
      for (final option in of(ClarificationOptionGroup.errand)) ...[
        tile(option),
        if (_selected.contains(option.id) && (option.needsPlace ?? false))
          _buildAt(option),
        if (gaps[option.id] case final next?)
          CheckboxListTile(
            key: Key('clarify-home-between-${option.id}'),
            value: _homeBetween.contains(option.id),
            enabled: !widget.busy,
            onChanged: (on) => setState(
              () => on ?? false
                  ? _homeBetween.add(option.id)
                  : _homeBetween.remove(option.id),
            ),
            title: Text('「${next.label}」までの間に、いったん帰宅する'),
            controlAffinity: ListTileControlAffinity.leading,
            contentPadding: const EdgeInsets.only(left: 24),
            dense: true,
          ),
      ],
      if (stops.isNotEmpty) ...[
        const SizedBox(height: 8),
        const Text('立寄り', style: TextStyle(fontWeight: FontWeight.w600)),
        for (final option in stops) tile(option),
      ],
    ];
  }

  /// 迎え方（自宅で／外出先で／場所を入力）
  Widget _buildAt(ClarificationOption option) {
    final at = _at[option.id] ?? ClarifyRequestPlacesItemAt.home;
    return Padding(
      padding: const EdgeInsets.only(left: 24),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          RadioGroup<ClarifyRequestPlacesItemAt>(
            groupValue: at,
            onChanged: (value) {
              if (value != null) setState(() => _at[option.id] = value);
            },
            child: Column(
              children: [
                for (final value in ClarifyRequestPlacesItemAt.values)
                  RadioListTile<ClarifyRequestPlacesItemAt>(
                    key: Key('clarify-at-${option.id}-${value.name}'),
                    value: value,
                    enabled: !widget.busy,
                    title: Text(switch (value) {
                      ClarifyRequestPlacesItemAt.home => '自宅で',
                      ClarifyRequestPlacesItemAt.stay => '外出先で',
                      ClarifyRequestPlacesItemAt.place => '場所を入力',
                    }),
                    contentPadding: EdgeInsets.zero,
                    dense: true,
                  ),
              ],
            ),
          ),
          if (at == ClarifyRequestPlacesItemAt.place)
            _textField(
              'clarify-at-text-${option.id}',
              _placeText.putIfAbsent(option.id, TextEditingController.new),
              '「${option.label}」の場所',
              100,
            ),
        ],
      ),
    );
  }
}
