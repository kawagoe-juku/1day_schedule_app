import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../api/api_client.dart';
import '../api/api_exception.dart';
import '../api/generated/api.dart';
import '../profile/profile_fields.dart';
import '../profile/profile_providers.dart';
import '../routing/app_router.dart';
import '../widgets/app_frame.dart';
import '../widgets/async_value_view.dart';
import '../widgets/form_field_frame.dart';
import '../widgets/load_error_view.dart';
import 'email_change_dialog.dart';

/// 2.2.7 プロファイル編集画面。
class ProfileEditScreen extends ConsumerWidget {
  const ProfileEditScreen({super.key});

  static const title = 'プロファイル編集';

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return AppFrame(
      title: title,
      // 保存していない入力は、そのまま捨てる
      onBack: () => context.go(AppRoutes.settings),
      child: AsyncValueView(
        value: ref.watch(profileProvider),
        onRetry: () => ref.invalidate(profileProvider),
        builder: (profile) =>
            _ProfileForm(key: ObjectKey(profile), initial: profile),
      ),
    );
  }
}

class _ProfileForm extends ConsumerStatefulWidget {
  const _ProfileForm({super.key, required this.initial});

  final Profile initial;

  @override
  ConsumerState<_ProfileForm> createState() => _ProfileFormState();
}

class _ProfileFormState extends ConsumerState<_ProfileForm> {
  /// 表示するメールアドレス。変更の直後は、サーバが古い値を返すことがあるので、
  /// この画面にいる間は、変更で受け取った値を出す
  late String _email = widget.initial.email;

  late final _homeAddress = TextEditingController(
    text: widget.initial.homeAddress ?? '',
  );

  /// 候補から選んだ住所の ID。入力欄を書き換えたら消す
  String? _homePlaceId;
  String? _homeError;

  late List<FrequentStation> _stations = widget.initial.frequentStations;
  String? _stationError;

  late WalkingSpeed _walkingSpeed = widget.initial.walkingSpeed;
  late final _preparationTime = TextEditingController(
    text: '${widget.initial.preparationTimeMinutes}',
  );
  String? _preparationTimeError;

  bool _submitting = false;

  /// 保存の失敗のうち、項目に結び付かないもの（通信できない・サーバの障害）
  String? _submitError;

  @override
  void dispose() {
    _homeAddress.dispose();
    _preparationTime.dispose();
    super.dispose();
  }

  void _snack(String message) => ScaffoldMessenger.of(context)
    ..removeCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(message)));

  Future<void> _changeEmail() async {
    final email = await showDialog<String>(
      context: context,
      barrierDismissible: false,
      builder: (context) => EmailChangeDialog(currentEmail: _email),
    );
    if (email == null || !mounted) return;
    setState(() => _email = email);
    _snack('メールアドレスを変更しました');
  }

  Future<void> _save() async {
    if (_submitting) return;
    final homeAddress = _homeAddress.text.trim();
    final homeError = homeAddress.isEmpty ? '自宅住所を入力してください' : null;
    final preparationTimeError = validatePreparationTime(_preparationTime.text);
    setState(() {
      _homeError = homeError;
      _preparationTimeError = preparationTimeError;
      _stationError = null;
      _submitError = null;
    });
    if (homeError != null || preparationTimeError != null) return;

    // 住所は、元と違うか、候補から選び直したときだけ送る（送ると、サーバが座標を取り直す）
    final homeChanged =
        homeAddress != (widget.initial.homeAddress ?? '') ||
        _homePlaceId != null;
    setState(() => _submitting = true);
    try {
      await ref
          .read(apiProvider)
          .profile
          .updateProfile(
            body: ProfileUpdate(
              homeAddress: homeChanged ? homeAddress : null,
              homePlaceId: homeChanged ? _homePlaceId : null,
              frequentStations: _stations,
              walkingSpeed: _walkingSpeed,
              preparationTimeMinutes: int.parse(_preparationTime.text.trim()),
            ),
          );
      if (!mounted) return;
      _snack('保存しました');
      // 画面を離れると、取得済みのプロファイルは捨てられる（次に開いたときに取り直す）
      context.go(AppRoutes.settings);
    } on Object catch (error) {
      if (!mounted) return;
      final failure = ApiException.from(error);
      String? first(bool Function(String field) test) {
        for (final entry in failure.fieldErrors.entries) {
          if (test(entry.key)) return entry.value;
        }
        return null;
      }

      final home = first((f) => f == 'homeAddress' || f == 'homePlaceId');
      final stations = first((f) => f.startsWith('frequentStations'));
      final preparation = first((f) => f == 'preparationTimeMinutes');
      setState(() {
        _submitting = false;
        _homeError = home;
        _stationError = stations;
        _preparationTimeError = preparation;
        if (home != null) _homePlaceId = null; // 住所を確認できなかったので、選び直してもらう
        if (home == null && stations == null && preparation == null) {
          _submitError = failure.message;
        }
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        FormFieldFrame(
          label: 'メールアドレス',
          labelsChild: false,
          child: Row(
            children: [
              Expanded(
                child: Semantics(label: 'メールアドレス', child: Text(_email)),
              ),
              const SizedBox(width: 8),
              OutlinedButton(
                key: const Key('profile-email-change'),
                onPressed: _submitting ? null : _changeEmail,
                child: const Text('変更'),
              ),
            ],
          ),
        ),
        // 送信中は入力できないようにする（送信に入らない変更が、保存後の画面遷移で消えるのを防ぐ）
        AbsorbPointer(
          key: const Key('profile-fields'),
          absorbing: _submitting,
          child: ExcludeFocus(
            excluding: _submitting,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                HomeAddressField(
                  fieldKey: const Key('profile-home-address'),
                  controller: _homeAddress,
                  errorText: _homeError,
                  hint: '変更するときは、住所を入力し、表示された候補から選んでください。',
                  onTyped: () => setState(() {
                    _homePlaceId = null;
                    _homeError = null;
                  }),
                  onSelected: (placeId) => setState(() {
                    _homePlaceId = placeId;
                    _homeError = null;
                  }),
                ),
                FrequentStationsField(
                  fieldKey: const Key('profile-station'),
                  stations: _stations,
                  withLabels: true,
                  errorText: _stationError,
                  hint:
                      '駅名を入力し、候補から選ぶと登録されます（${_stations.length}/$maxFrequentStations件）。',
                  onTyped: () {
                    if (_stationError != null) {
                      setState(() => _stationError = null);
                    }
                  },
                  onChanged: (stations) => setState(() {
                    _stations = stations;
                    _stationError = null;
                  }),
                ),
                FormFieldFrame(
                  label: '徒歩速度',
                  child: DropdownButtonFormField<WalkingSpeed>(
                    key: const Key('profile-walking-speed'),
                    initialValue: _walkingSpeed,
                    items: [
                      for (final speed in WalkingSpeed.values)
                        DropdownMenuItem(
                          value: speed,
                          child: Text(walkingSpeedLabel(speed)),
                        ),
                    ],
                    onChanged: (speed) {
                      if (speed != null) setState(() => _walkingSpeed = speed);
                    },
                  ),
                ),
                FormFieldFrame(
                  label: '準備時間（分）',
                  errorText: _preparationTimeError,
                  footer: const FieldHint(
                    '外出の準備にかかる時間の目安です（$preparationTimeMin〜$preparationTimeMax分）。',
                  ),
                  child: TextField(
                    key: const Key('profile-preparation-time'),
                    controller: _preparationTime,
                    keyboardType: TextInputType.number,
                    inputFormatters: [LengthLimitingTextInputFormatter(4)],
                    onChanged: (_) {
                      if (_preparationTimeError != null) {
                        setState(() => _preparationTimeError = null);
                      }
                    },
                  ),
                ),
              ],
            ),
          ),
        ),
        if (_submitError case final message?)
          Padding(
            padding: const EdgeInsets.only(bottom: 16),
            child: LoadErrorView(message: message, onRetry: _save),
          ),
        FilledButton(
          key: const Key('profile-save'),
          onPressed: _submitting ? null : _save,
          child: Text(_submitting ? '保存中…' : '保存'),
        ),
      ],
    );
  }
}
