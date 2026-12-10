import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../api/api_client.dart';
import '../api/api_exception.dart';
import '../api/generated/api.dart';
import '../auth/session_controller.dart';
import '../plans/plan_providers.dart';
import '../plans/plan_store.dart';
import '../routing/app_router.dart';
import '../theme/app_theme.dart';
import '../widgets/app_frame.dart';
import '../widgets/clarification_card.dart';
import '../widgets/form_field_frame.dart';
import '../widgets/load_error_view.dart';

/// 2.2.2 ホーム／入力画面。用事を入力して計画を作る。確認が要るときは、入力欄の場所に確認質問カードを出す。
class HomeScreen extends ConsumerStatefulWidget {
  const HomeScreen({super.key});

  static const title = 'ホーム';
  static const inputMaxLength = 500;

  /// 確認の途中だった計画の取り直しを待つ時間の上限（超えたら通常入力を出す）
  static const restoreTimeout = Duration(seconds: 5);

  @override
  ConsumerState<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends ConsumerState<HomeScreen> {
  final _input = TextEditingController();

  /// 送信中（二重送信を防ぐ）
  bool _busy = false;

  /// 確認の途中だった計画があるかを確かめている間（再読み込みの直後）
  bool _restoring = true;

  /// 確認中の計画（確認質問カードを出している間だけ）
  Plan? _clarifying;

  /// 入力欄・確認カードの下に出すエラーと、その内訳（計画を作れなかった理由）
  String? _error;
  List<String> _errorDetails = const [];

  /// 自宅が未設定（プロファイル編集へ案内する）
  bool _homeNotSet = false;

  /// 通信・サーバの失敗（領域内に出し、[_retry] でやり直せる）
  ApiException? _failure;
  VoidCallback? _retry;

  PlansClient get _plans => ref.read(apiProvider).plans;

  @override
  void initState() {
    super.initState();
    _restore();
  }

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  /// 確認質問の途中で画面を離れた（再読み込みした）計画があれば、続きの確認カードを出す。
  Future<void> _restore() async {
    final id = await PlanStore.pendingPlanId();
    if (id != null && mounted) {
      try {
        final plan = await runPlanRequest(
          (token) => _plans.getPlan(planId: id, cancelToken: token),
          timeout: HomeScreen.restoreTimeout,
        );
        if (!mounted) return;
        // 対象日を過ぎた計画は、回答しても続けられない（PLAN_EXPIRED）ので、出さずに忘れる
        final today = jstDate(ref.read(clockProvider)());
        if (plan.status == PlanStatus.clarifying &&
            plan.clarification != null &&
            plan.targetDate.compareTo(today) >= 0) {
          // 「入力をやり直す」で、元の入力文から直せるようにする
          _input.text = plan.inputText;
          _clarifying = plan;
        } else {
          await PlanStore.setPendingPlanId(null);
        }
      } on Object catch (error) {
        // 計画が無い（404）ときだけ忘れる。ほかの失敗（通信・サーバの一時的な失敗）は残し、次に開いたときにもう一度確かめる
        if (ApiException.from(error).kind == ApiErrorKind.notFound) {
          await PlanStore.setPendingPlanId(null);
        }
      }
    }
    if (mounted) setState(() => _restoring = false);
  }

  /// 確認カードを閉じ、途中の計画を忘れる。
  void _leaveClarification() {
    _clarifying = null;
    PlanStore.setPendingPlanId(null);
  }

  void _generate() {
    final text = _input.text.trim();
    if (text.isEmpty) {
      setState(() => _error = '用事を入力してください');
      return;
    }
    _send(
      (token) => _plans.createPlan(
        body: CreatePlanRequest(inputText: text),
        cancelToken: token,
      ),
    );
  }

  void _answer(ClarifyRequest request) {
    final id = _clarifying!.id;
    _send(
      (token) => _plans.answerClarification(
        planId: id,
        body: request,
        cancelToken: token,
      ),
    );
  }

  /// 計画の API を呼び、結果に合わせて画面を切り替える。送信中は何もしない。
  Future<void> _send(Future<Plan> Function(CancelToken token) call) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
      _errorDetails = const [];
      _homeNotSet = false;
      _failure = null;
      _retry = () => _send(call);
    });
    try {
      _show(await runPlanRequest(call));
    } on Object catch (error) {
      await _onFailure(ApiException.from(error));
    }
    if (mounted) setState(() => _busy = false);
  }

  void _show(Plan plan, {String? notice}) {
    if (!mounted) return;
    // 買う品目は最初の応答にだけ入る（確認の途中でも）。品目の無い応答では、覚えたものを変えない
    rememberPurchaseItems(ref, plan);
    switch (plan.status) {
      case PlanStatus.completed:
        PlanStore.setPendingPlanId(null);
        context.go(AppRoutes.planResult('${plan.id}'));
      case PlanStatus.clarifying when plan.clarification != null:
        // 再読み込みしても続きから答えられるよう、計画の ID を覚える
        PlanStore.setPendingPlanId(plan.id);
        setState(() {
          _clarifying = plan;
          _error = notice;
        });
      default:
        setState(() {
          _leaveClarification();
          _error = '計画を作れませんでした';
          _errorDetails = plan.warnings;
        });
    }
  }

  Future<void> _onFailure(ApiException failure) async {
    if (!mounted) return;
    final clarifying = _clarifying;
    switch (failure.kind) {
      // ログイン切れは、共通の仕組みがログイン画面へ送る
      case ApiErrorKind.unauthorized:
        break;
      case ApiErrorKind.validation || ApiErrorKind.rateLimited:
        setState(
          () => _error =
              failure.fieldErrors.values.firstOrNull ?? failure.message,
        );
      case ApiErrorKind.conflict:
        switch (conflictReason(failure)) {
          case 'HOME_NOT_SET':
            setState(() => _homeNotSet = true);
          case 'PLAN_EXPIRED':
            setState(() {
              _leaveClarification();
              _error = '対象日を過ぎたため、続けられません。もう一度入力してください';
            });
          case 'TOKEN_MISMATCH' || 'STATE_MISMATCH' || 'CONCURRENT_UPDATE'
              when clarifying != null:
            // ほかの画面・タブで進んだ計画。取り直して、いまの状態を出す
            try {
              final latest = await runPlanRequest(
                (token) =>
                    _plans.getPlan(planId: clarifying.id, cancelToken: token),
              );
              if (latest.status == PlanStatus.error) {
                if (mounted) setState(_leaveClarification);
              } else {
                _show(latest, notice: '確認の内容が更新されました。もう一度回答してください');
              }
            } on Object catch (error) {
              if (mounted) setState(() => _failure = ApiException.from(error));
            }
          default:
            setState(() => _error = failure.message);
        }
      case ApiErrorKind.notFound when clarifying != null:
        setState(() {
          _leaveClarification();
          _error = '確認の途中の計画が見つかりません。もう一度入力してください';
        });
      default:
        setState(() => _failure = failure);
    }
  }

  @override
  Widget build(BuildContext context) {
    final wide = MediaQuery.sizeOf(context).width >= AppSizes.wideBreakpoint;
    final main = _restoring
        ? const Center(child: CircularProgressIndicator())
        : _clarifying == null
        ? _buildInput()
        : _buildClarification();
    final shortcuts = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const Text('ショートカット', style: TextStyle(fontWeight: FontWeight.w600)),
        const SizedBox(height: 8),
        for (final (label, path) in const [
          ('ルーティン', AppRoutes.routines),
          ('メモ', AppRoutes.memos),
          ('設定', AppRoutes.settings),
        ])
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: OutlinedButton(
              onPressed: () => context.go(path),
              child: Text(label),
            ),
          ),
      ],
    );
    return AppFrame(
      title: HomeScreen.title,
      child: wide
          ? Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(child: main),
                const SizedBox(width: 24),
                SizedBox(width: 240, child: shortcuts),
              ],
            )
          : Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [main, const SizedBox(height: 24), shortcuts],
            ),
    );
  }

  /// 通常入力
  Widget _buildInput() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        FormFieldFrame(
          label: '用事入力',
          required: true,
          errorText: _error,
          footer: _buildMessages(),
          child: TextField(
            key: const Key('home-input'),
            controller: _input,
            enabled: !_busy,
            maxLength: HomeScreen.inputMaxLength,
            maxLines: 4,
            // 入力を直し始めたら、前の入力へのエラーを消す
            onChanged: (_) {
              if (_error != null) setState(() => _error = null);
            },
            decoration: const InputDecoration(
              hintText: '例：明日、東京駅に13時に待ち合わせ。帰りにカレーの食材を買いたい',
            ),
          ),
        ),
        // 音声入力は準備のみ（押せない状態で出す）
        const OutlinedButton(onPressed: null, child: Text('音声入力（準備中）')),
        const SizedBox(height: 8),
        FilledButton(
          key: const Key('home-generate'),
          onPressed: _busy ? null : _generate,
          child: _busy
              ? const Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    SizedBox.square(
                      dimension: 16,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: Colors.white,
                      ),
                    ),
                    SizedBox(width: 8),
                    Text('計画を作成しています…'),
                  ],
                )
              : const Text('計画生成'),
        ),
      ],
    );
  }

  /// 確認質問（入力欄の場所に出す）
  Widget _buildClarification() {
    final clarification = _clarifying!.clarification!;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        ClarificationCard(
          key: ValueKey(clarification.token),
          clarification: clarification,
          busy: _busy,
          errorText: _error,
          onSubmit: _answer,
        ),
        ?_buildMessages(),
        const SizedBox(height: 8),
        TextButton(
          onPressed: _busy
              ? null
              : () => setState(() {
                  _leaveClarification();
                  _error = null;
                  _failure = null;
                }),
          child: const Text('入力をやり直す'),
        ),
      ],
    );
  }

  /// エラーの内訳・自宅の案内・通信の失敗（あるものだけ）
  Widget? _buildMessages() {
    final failure = _failure;
    final children = [
      for (final detail in _errorDetails)
        Text(
          '・$detail',
          style: const TextStyle(color: AppColors.danger, fontSize: 13),
        ),
      if (_homeNotSet) ...[
        const FieldErrorText('自宅の住所が未設定です。設定のプロファイル編集で登録してください'),
        const SizedBox(height: 8),
        OutlinedButton(
          onPressed: () => context.go(AppRoutes.profileEdit),
          child: const Text('プロファイル編集へ'),
        ),
      ],
      if (failure != null && !_busy)
        Padding(
          padding: const EdgeInsets.only(top: 8),
          child: LoadErrorView(
            message: failure.message,
            onRetry: () => _retry?.call(),
          ),
        ),
    ];
    return children.isEmpty
        ? null
        : Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: children,
          );
  }
}
