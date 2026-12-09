import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../api/generated/api.dart';
import '../theme/app_theme.dart';
import '../widgets/form_field_frame.dart';
import '../widgets/suggestion_field.dart';
import 'profile_providers.dart';

/// 入力欄の下に出す補足の文。
class FieldHint extends StatelessWidget {
  const FieldHint(this.text, {super.key});

  final String text;

  @override
  Widget build(BuildContext context) {
    return Text(
      text,
      style: const TextStyle(color: AppColors.textMuted, fontSize: 13),
    );
  }
}

/// 自宅住所の入力（候補つき）。初回設定とプロファイル編集で使う。
///
/// 入力欄の文字は [controller] が持つ。候補を選ぶと、その住所を入力欄に入れて [onSelected] に
/// 候補の ID を渡す。書き換えたら [onTyped] を呼ぶ（前に選んだ候補を無効にする合図）。
class HomeAddressField extends ConsumerWidget {
  const HomeAddressField({
    super.key,
    required this.fieldKey,
    required this.controller,
    required this.onTyped,
    required this.onSelected,
    required this.hint,
    this.errorText,
    this.focusNode,
    this.searchOnFocus = false,
    this.onSubmitted,
  });

  static const label = '自宅住所';

  final Key fieldKey;
  final TextEditingController controller;
  final VoidCallback onTyped;
  final ValueChanged<String> onSelected;
  final String hint;
  final String? errorText;
  final FocusNode? focusNode;

  /// 文字の入った入力欄に移っただけで、候補を出すか
  final bool searchOnFocus;
  final VoidCallback? onSubmitted;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return FormFieldFrame(
      label: label,
      required: true,
      errorText: errorText,
      labelsChild: false,
      footer: FieldHint(hint),
      child: SuggestionField<AddressSuggestionListItemsItem>(
        fieldKey: fieldKey,
        controller: controller,
        focusNode: focusNode,
        semanticLabel: FormFieldFrame.semanticLabelOf(label, required: true),
        searchOnFocus: searchOnFocus,
        onSubmitted: onSubmitted,
        maxLength: homeAddressMaxLength,
        hintText: '例：東京都千代田区丸の内1丁目',
        search: (query) async =>
            (await ref.read(apiProvider).profile.suggestAddresses(q: query))
                .items,
        itemLabel: (item) => item.description,
        onChanged: (_) => onTyped(),
        onSelected: (item) {
          controller.text = item.description;
          onSelected(item.placeId);
        },
      ),
    );
  }
}

/// よく使う駅の入力（候補つき・20件まで）。初回設定とプロファイル編集で使う。
///
/// 駅名を入力して候補から選ぶと、[stations] に足した一覧を [onChanged] に渡す。
/// [withLabels] なら、駅ごとにラベル（自宅・勤務先など）の入力欄を出す。
class FrequentStationsField extends ConsumerStatefulWidget {
  const FrequentStationsField({
    super.key,
    required this.fieldKey,
    required this.stations,
    required this.onChanged,
    required this.hint,
    this.errorText,
    this.onTyped,
    this.withLabels = false,
  });

  static const label = 'よく使う駅';

  /// ラベルの文字数の上限（サーバの入力チェックと合わせる）
  static const labelMaxLength = 50;

  final Key fieldKey;
  final List<FrequentStation> stations;
  final ValueChanged<List<FrequentStation>> onChanged;
  final String hint;

  /// 呼び出し側が出すエラー（サーバが返したものなど）。追加できない理由は、この部品が出す
  final String? errorText;

  /// 入力欄を書き換えたとき（呼び出し側のエラーを消す合図）
  final VoidCallback? onTyped;
  final bool withLabels;

  @override
  ConsumerState<FrequentStationsField> createState() =>
      _FrequentStationsFieldState();
}

class _FrequentStationsFieldState extends ConsumerState<FrequentStationsField> {
  final _input = TextEditingController();

  /// 追加できなかった理由（上限・重複）
  String? _error;

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  void _add(StationSuggestionListItemsItem station) {
    final stations = widget.stations;
    if (stations.length >= maxFrequentStations) {
      setState(
        () => _error = 'よく使う駅は$maxFrequentStations件まで登録できます。これ以上は追加できません',
      );
    } else if (stations.any((s) => s.stationCode == station.stationCode)) {
      setState(() => _error = '「${station.stationName}」は登録済みです');
    } else {
      _input.clear();
      _change([
        ...stations,
        FrequentStation(
          stationCode: station.stationCode,
          stationName: station.stationName,
        ),
      ]);
    }
  }

  void _change(List<FrequentStation> stations) {
    setState(() => _error = null);
    widget.onChanged(stations);
  }

  void _remove(FrequentStation station) => _change([
    for (final other in widget.stations)
      if (other != station) other,
  ]);

  void _setLabel(FrequentStation station, String text) {
    final label = text.trim();
    _change([
      for (final other in widget.stations)
        other == station
            ? FrequentStation(
                stationCode: station.stationCode,
                stationName: station.stationName,
                label: label.isEmpty ? null : label,
              )
            : other,
    ]);
  }

  @override
  Widget build(BuildContext context) {
    final stations = widget.stations;
    return FormFieldFrame(
      label: FrequentStationsField.label,
      errorText: _error ?? widget.errorText,
      labelsChild: false,
      footer: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          FieldHint(widget.hint),
          if (stations.isNotEmpty) const SizedBox(height: 8),
          if (widget.withLabels)
            for (final station in stations)
              Padding(
                // 行を消しても、ほかの駅のラベルの入力が入れ替わらないよう、駅ごとに見分ける
                // （同じ名前で駅コードの違う駅がある）
                key: ValueKey(station.stationCode ?? station.stationName),
                padding: const EdgeInsets.only(bottom: 8),
                child: Row(
                  children: [
                    Expanded(child: Text(station.stationName)),
                    const SizedBox(width: 8),
                    Expanded(
                      child: TextFormField(
                        key: Key(
                          'station-label-${station.stationCode ?? station.stationName}',
                        ),
                        initialValue: station.label,
                        maxLength: FrequentStationsField.labelMaxLength,
                        decoration: const InputDecoration(
                          hintText: 'ラベル（例：勤務先）',
                          counterText: '',
                          isDense: true,
                        ),
                        onChanged: (text) => _setLabel(station, text),
                      ),
                    ),
                    IconButton(
                      tooltip: '${station.stationName}を削除',
                      onPressed: () => _remove(station),
                      icon: const Icon(Icons.close),
                    ),
                  ],
                ),
              )
          else if (stations.isNotEmpty)
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                for (final station in stations)
                  InputChip(
                    label: Text(station.stationName),
                    deleteButtonTooltipMessage: '${station.stationName}を削除',
                    onDeleted: () => _remove(station),
                  ),
              ],
            ),
        ],
      ),
      child: SuggestionField<StationSuggestionListItemsItem>(
        fieldKey: widget.fieldKey,
        controller: _input,
        semanticLabel: FormFieldFrame.semanticLabelOf(
          FrequentStationsField.label,
        ),
        maxLength: stationNameMaxLength,
        hintText: '例：新宿',
        search: (query) async =>
            (await ref.read(apiProvider).profile.suggestStations(q: query))
                .items,
        itemLabel: (item) => item.stationName,
        itemDetail: (item) => item.prefecture,
        onChanged: (_) {
          if (_error != null) setState(() => _error = null);
          widget.onTyped?.call();
        },
        onSelected: _add,
      ),
    );
  }
}
