import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../api/api_client.dart';
import '../api/api_exception.dart';
import '../api/generated/api.dart';
import '../auth/session_controller.dart';
import '../plans/plan_map_data.dart';
import '../plans/plan_providers.dart';
import '../plans/plan_store.dart';
import '../routing/app_router.dart';
import '../theme/app_theme.dart';
import '../widgets/app_frame.dart';
import '../widgets/async_value_view.dart';
import '../widgets/confirm_dialog.dart';
import '../widgets/form_field_frame.dart';
import '../widgets/load_error_view.dart';
import '../widgets/plan_map.dart';
import '../widgets/plan_timeline.dart';

/// 地図とタイムラインの見せ方
enum PlanView { map, balanced, list }

/// 2.2.3 行動計画結果画面。地図・タイムラインを出し、自然文での修正、項目の削除、計画の削除ができる。
class PlanResultScreen extends ConsumerStatefulWidget {
  const PlanResultScreen({super.key, required this.planId});

  static const title = '行動計画';
  static const reviseMaxLength = 500;

  /// 表示する行動計画の ID
  final String planId;

  @override
  ConsumerState<PlanResultScreen> createState() => _PlanResultScreenState();
}

class _PlanResultScreenState extends ConsumerState<PlanResultScreen> {
  final _revise = TextEditingController();

  /// 修正・削除の応答で受け取った、最新の計画（無ければ、取得した計画を出す）
  Plan? _latest;

  /// 地図を大きく／均等／一覧だけ。この画面を開いている間だけ覚える
  var _view = PlanView.balanced;

  /// 送信中（二重送信を防ぐ）
  bool _busy = false;

  /// 詳細を開いている項目の ID
  final _expanded = <int>{};

  /// 修正欄の下に出すエラー
  String? _reviseError;

  /// 対象日を過ぎた計画（修正・削除ができない）のときの、サーバの文
  String? _expired;

  /// 通信・サーバの失敗（修正欄の下に出し、[_retry] でやり直せる）
  ApiException? _failure;
  VoidCallback? _retry;

  /// [_failure] の文の前に添える言葉（計画の削除の失敗のとき。再試行が何をやり直すのかを示す）
  String _failureLead = '';

  PlansClient get _plans => ref.read(apiProvider).plans;

  @override
  void dispose() {
    _revise.dispose();
    super.dispose();
  }

  void _snack(String message) =>
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(message)));

  void _submitRevision(Plan plan) {
    final instruction = _revise.text.trim();
    if (instruction.isEmpty) {
      setState(() => _reviseError = '修正内容を入力してください');
      return;
    }
    final items = ref.read(purchaseItemsProvider)[plan.id] ?? const [];
    _send(
      plan.id,
      (token) => _plans.revisePlan(
        planId: plan.id,
        body: ReviseRequest(
          instruction: instruction,
          purchaseItems: items.isEmpty
              ? null
              : [
                  for (final item in items)
                    ReviseRequestPurchaseItemsItem(
                      sourceId: item.sourceId,
                      items: item.items,
                    ),
                ],
        ),
        cancelToken: token,
      ),
      done: '計画を修正しました',
      clearInput: true,
    );
  }

  Future<void> _confirmDelete(Plan plan, PlanItem item) async {
    final ok = await confirmDialog(
      context,
      '「${PlanTimeline.titleOf(item)}」を削除しますか？ 前後の移動を作り直します',
    );
    if (!ok) return;
    await _send(
      plan.id,
      (token) => _plans.deletePlanItem(
        planId: plan.id,
        itemId: item.id,
        cancelToken: token,
      ),
      done: '項目を削除しました',
    );
  }

  /// 計画そのものを削除する。確認のあと送り、成功したらホームへ戻る。
  /// すでに消えている計画（取り直しても無い）も、成功と同じに扱う。失敗したら、計画はそのままにしてエラーを出す。
  Future<void> _confirmDeletePlan(Plan plan) async {
    final ok = await confirmDialog(context, 'この計画を削除しますか？ 削除すると元に戻せません');
    if (!ok || !mounted) return;
    await _deletePlan(plan.id);
  }

  Future<void> _deletePlan(int planId) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _reviseError = null;
      _failure = null;
      _failureLead = '計画を削除できませんでした。';
      _retry = () => _deletePlan(planId);
    });
    // 応答の前に画面を離れても続けられるよう、必要なものを先に取っておく
    // （画面が無くなったあとは、ref も context も使えない）
    final messenger = ScaffoldMessenger.of(context);
    final router = GoRouter.of(context);
    final plans = _plans;
    final purchaseItems = ref.read(purchaseItemsProvider);
    final container = ProviderScope.containerOf(context, listen: false);
    final failure = await _requestPlanDeletion(plans, planId);
    if (failure != null) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        // ログイン切れは、共通の仕組みがログイン画面へ送る
        if (failure.kind != ApiErrorKind.unauthorized) _failure = failure;
      });
      return;
    }
    // ブラウザに残した覚え書き（買う品目・確認の途中の計画 ID）も消す。画面を離れていても消す
    purchaseItems.remove(planId);
    await PlanStore.forget(planId);
    // ホームへの移動と知らせは、この画面が残っているときだけ
    if (!mounted) {
      // 送信中に画面を離れ、同じ計画を開き直していたら、その画面に消した計画が残る。取り直させる
      container.invalidate(planProvider(planId));
      return;
    }
    // 計画は取り直さない（「計画が見つかりません」を出さずに、先にホームへ移る）
    router.go(AppRoutes.home);
    messenger.showSnackBar(const SnackBar(content: Text('計画を削除しました')));
  }

  /// 計画の削除を送る。消えたら null、消えていなければ失敗を返す。
  ///
  /// 応答が 404 のときは、すでに消えているのか、削除が届いていないのか（削除のルートが無い
  /// 古いサーバ）が分からない。計画を 1 回取り直して、それもサーバの 404 なら消えたものとして扱い、
  /// 計画が返ってきたら失敗にする。
  ///
  /// 「消えた」と見なすのは、サーバが返した 404（[_isServerNotFound]）だけ。途中の経路
  /// （ALB の固定応答・CloudFront）の 404・403 は、サーバに届いていないので、失敗にする。
  static Future<ApiException?> _requestPlanDeletion(
    PlansClient plans,
    int planId,
  ) async {
    Future<T> limited<T>(Future<T> Function(CancelToken token) call) {
      final token = CancelToken();
      return call(token).timeout(
        planRequestTimeout,
        onTimeout: () {
          token.cancel();
          throw const ApiException(
            kind: ApiErrorKind.timeout,
            message: ApiException.timeoutMessage,
          );
        },
      );
    }

    try {
      await limited(
        (token) => plans.deletePlan(planId: planId, cancelToken: token),
      );
      return null;
    } on Object catch (error) {
      final failure = ApiException.from(error);
      if (failure.kind != ApiErrorKind.notFound) return failure;
      if (!_isServerNotFound(failure)) return _notReached;
    }
    try {
      await limited(
        (token) => plans.getPlan(planId: planId, cancelToken: token),
      );
      return const ApiException(
        kind: ApiErrorKind.server,
        message: '計画が残っています。時間をおいて、もう一度お試しください',
      );
    } on Object catch (error) {
      final failure = ApiException.from(error);
      if (failure.kind != ApiErrorKind.notFound) return failure;
      return _isServerNotFound(failure) ? null : _notReached;
    }
  }

  /// サーバが返した 404 か。サーバのエラーには、必ず `requestId` が付く。
  /// 途中の経路（ALB の固定応答など）の 404・403 には付かない。
  static bool _isServerNotFound(ApiException failure) =>
      failure.kind == ApiErrorKind.notFound &&
      failure.statusCode == 404 &&
      failure.requestId != null;

  /// サーバに届かなかった「対象がない」（途中の経路の 404・403）。消えたかどうかは分からない
  static const _notReached = ApiException(
    kind: ApiErrorKind.server,
    message: ApiException.unexpectedMessage,
  );

  /// 修正・削除を送り、応答の計画に差し替える。失敗したら、計画はそのままにしてエラーを出す。
  Future<void> _send(
    int planId,
    Future<Plan> Function(CancelToken token) call, {
    required String done,
    bool clearInput = false,
  }) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _reviseError = null;
      _failure = null;
      _failureLead = '';
      _retry = () => _send(planId, call, done: done, clearInput: clearInput);
    });
    try {
      final plan = await runPlanRequest(call);
      if (!mounted) return;
      rememberPurchaseItems(ref, plan);
      setState(() {
        _latest = plan;
        // 項目の ID は振り直されるので、開いていた詳細は閉じる
        _expanded.clear();
        if (clearInput) _revise.clear();
      });
      _snack(done);
    } on Object catch (error) {
      if (mounted) _onFailure(planId, ApiException.from(error));
    }
    if (mounted) setState(() => _busy = false);
  }

  void _onFailure(int planId, ApiException failure) {
    final reason = conflictReason(failure);
    switch (failure.kind) {
      // ログイン切れは、共通の仕組みがログイン画面へ送る
      case ApiErrorKind.unauthorized:
        break;
      case ApiErrorKind.conflict when reason == 'NOT_DELETABLE':
        _snack(failure.fieldErrors[reason] ?? failure.message);
      case ApiErrorKind.conflict when reason == 'PLAN_EXPIRED':
        setState(
          () => _expired = failure.fieldErrors[reason] ?? failure.message,
        );
      case ApiErrorKind.conflict
          when reason == 'STATE_MISMATCH' || reason == 'CONCURRENT_UPDATE':
      case ApiErrorKind.notFound:
        // ほかの画面・タブで変わった計画。取り直して、いまの内容を出す
        setState(() => _latest = null);
        ref.invalidate(planProvider(planId));
        _snack('計画が更新されていました。最新の内容を表示します');
      // 入力の誤り・回数の上限・そのほかの 409（自宅が未設定など）は、サーバの文を出す
      case ApiErrorKind.validation ||
          ApiErrorKind.rateLimited ||
          ApiErrorKind.conflict:
        setState(
          () => _reviseError =
              failure.fieldErrors.values.firstOrNull ?? failure.message,
        );
      default:
        setState(() => _failure = failure);
    }
  }

  @override
  Widget build(BuildContext context) {
    final id = int.tryParse(widget.planId);
    // 地図のキーは、計画の取得と並べて先に読む（地図を早く出すため）
    ref.watch(googleMapsKeyProvider);
    final fetched = id == null ? null : ref.watch(planProvider(id));
    final notFound =
        fetched == null ||
        (fetched.hasError &&
            !fetched.isLoading &&
            ApiException.from(fetched.error!).kind == ApiErrorKind.notFound);
    return AppFrame(
      title: PlanResultScreen.title,
      onBack: () => context.go(AppRoutes.home),
      child: notFound
          ? _buildUnavailable('計画が見つかりません')
          : AsyncValueView(
              value: fetched,
              onRetry: () => ref.invalidate(planProvider(id!)),
              builder: (plan) {
                final latest = _latest;
                return _buildPlan(latest?.id == plan.id ? latest! : plan);
              },
            ),
    );
  }

  /// 計画を出せないとき（見つからない・確認の途中・作れなかった）
  ///
  /// [resumeId] があれば、ホームでその計画の確認質問の続きを出す。
  Widget _buildUnavailable(
    String message, {
    List<String> details = const [],
    int? resumeId,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(message),
        for (final detail in details) Text('・$detail'),
        const SizedBox(height: 16),
        FilledButton(
          onPressed: () async {
            if (resumeId != null) await PlanStore.setPendingPlanId(resumeId);
            if (mounted) context.go(AppRoutes.home);
          },
          child: const Text('ホームへ'),
        ),
      ],
    );
  }

  Widget _buildPlan(Plan plan) {
    if (plan.status == PlanStatus.clarifying) {
      // 対象日を過ぎた計画は、ホームでも続けられない
      if (plan.targetDate.compareTo(jstDate(ref.read(clockProvider)())) < 0) {
        return _buildUnavailable('この計画は確認の途中のまま、対象日を過ぎました。ホームで入力し直してください');
      }
      return _buildUnavailable(
        'この計画は確認の途中です。ホームで続きの確認に答えてください',
        resumeId: plan.id,
      );
    }
    if (plan.status != PlanStatus.completed) {
      return _buildUnavailable('計画を作れませんでした', details: plan.warnings);
    }
    final wide = MediaQuery.sizeOf(context).width >= AppSizes.wideBreakpoint;
    final mapsKey = ref.watch(googleMapsKeyProvider);
    final large = _view == PlanView.map;
    // 「地図」では、画面の高さの約 65% を地図にする
    final mapHeight = large
        ? MediaQuery.sizeOf(context).height * 0.65
        : (wide ? 360.0 : 240.0);
    final map = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (_view == PlanView.list)
          const SizedBox.shrink()
        else if (mapsKey.isLoading)
          SizedBox(height: mapHeight)
        else
          PlanMap(
            // 計画が変わったら、表示範囲を合わせ直す
            key: ValueKey(plan.updatedAt),
            data: buildPlanMapData(plan),
            height: mapHeight,
            googleMapsKey: mapsKey.value,
          ),
        if (_view != PlanView.list) const SizedBox(height: 8),
        // 残り時間は準備のみ（値は出さない）
        const Text(
          '残り時間: --:--（準備中）',
          style: TextStyle(color: AppColors.textMuted),
        ),
      ],
    );
    final departure = plan.departureTime;
    final back = plan.returnTime;
    final date = DateTime.tryParse(plan.targetDate);
    final rest = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          [
            if (date != null) '${date.month}月${date.day}日',
            if (departure != null && back != null)
              '出発 ${hhmm(departure)} → 帰宅 ${hhmm(back)}',
          ].join('　'),
          style: const TextStyle(fontWeight: FontWeight.w600),
        ),
        const SizedBox(height: 12),
        if (plan.assumptions.isNotEmpty)
          _Notes(title: '仮定した内容', lines: plan.assumptions),
        if (plan.warnings.isNotEmpty)
          _Notes(title: '注意', lines: plan.warnings, color: AppColors.danger),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Wrap(
                  alignment: WrapAlignment.spaceBetween,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  spacing: 8,
                  runSpacing: 4,
                  children: [
                    const Text(
                      'タイムライン',
                      style: TextStyle(fontWeight: FontWeight.w600),
                    ),
                    SegmentedButton<PlanView>(
                      showSelectedIcon: false,
                      style: const ButtonStyle(
                        visualDensity: VisualDensity.compact,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                      segments: const [
                        ButtonSegment(
                          value: PlanView.map,
                          label: Text('地図', key: Key('view-map')),
                        ),
                        ButtonSegment(
                          value: PlanView.balanced,
                          label: Text('均等', key: Key('view-balanced')),
                        ),
                        ButtonSegment(
                          value: PlanView.list,
                          label: Text('一覧', key: Key('view-list')),
                        ),
                      ],
                      selected: {_view},
                      onSelectionChanged: (selected) =>
                          setState(() => _view = selected.first),
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                PlanTimeline(
                  items: plan.items,
                  purchaseItems:
                      ref.read(purchaseItemsProvider)[plan.id] ?? const [],
                  expanded: _expanded,
                  onToggle: (item) => setState(
                    () => _expanded.remove(item.id) || _expanded.add(item.id),
                  ),
                  onDelete: _busy || _expired != null
                      ? null
                      : (item) => _confirmDelete(plan, item),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 16),
        _buildRevise(plan),
      ],
    );
    // 広い幅：「地図」は地図2：右1、「均等」は地図を固定幅で並べる。「一覧」は縦に並べる（地図は無い）
    return wide && _view != PlanView.list
        ? Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (large)
                Expanded(flex: 2, child: map)
              else
                SizedBox(width: 420, child: map),
              const SizedBox(width: 24),
              Expanded(child: rest),
            ],
          )
        : Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [map, const SizedBox(height: 16), rest],
          );
  }

  /// 修正の入力と実行
  Widget _buildRevise(Plan plan) {
    final expired = _expired;
    final failure = _failure;
    final quota = plan.quota;
    // 回数が戻る時刻を過ぎていれば、上限に達していない（画面を開いたまま日をまたいだとき）
    final reachedLimit =
        quota.used >= quota.limit && DateTime.now().isBefore(quota.resetAt);
    final enabled = !_busy && expired == null;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (expired != null) ...[
          FieldErrorText(expired),
          const SizedBox(height: 8),
          OutlinedButton(
            onPressed: () => context.go(AppRoutes.home),
            child: const Text('ホームへ'),
          ),
          const SizedBox(height: 16),
        ],
        FormFieldFrame(
          label: '用事修正入力',
          errorText: _reviseError,
          footer: failure == null || _busy
              ? null
              : LoadErrorView(
                  message: '$_failureLead${failure.message}',
                  onRetry: () => _retry?.call(),
                ),
          child: TextField(
            key: const Key('revise-input'),
            controller: _revise,
            enabled: enabled,
            maxLength: PlanResultScreen.reviseMaxLength,
            maxLines: 2,
            decoration: const InputDecoration(hintText: '例：パンは買わなくていい'),
          ),
        ),
        FilledButton(
          key: const Key('revise-submit'),
          onPressed: enabled && !reachedLimit
              ? () => _submitRevision(plan)
              : null,
          child: Text(_busy ? '作り直しています…' : '修正実行'),
        ),
        const SizedBox(height: 8),
        // 延期／再計画は準備のみ（押せない状態で出す）
        const OutlinedButton(onPressed: null, child: Text('延期／再計画（準備中）')),
        const SizedBox(height: 8),
        // 計画の削除は、対象日を過ぎた計画でもできる
        OutlinedButton(
          key: const Key('plan-delete'),
          style: OutlinedButton.styleFrom(
            foregroundColor: AppColors.danger,
            side: const BorderSide(color: AppColors.danger),
          ),
          onPressed: _busy ? null : () => _confirmDeletePlan(plan),
          child: const Text('計画を削除'),
        ),
        const SizedBox(height: 8),
        Text(
          '本日の生成回数 ${quota.used}/${quota.limit}'
          '${reachedLimit ? '　本日の生成回数の上限に達しました' : ''}',
          style: const TextStyle(color: AppColors.textMuted, fontSize: 13),
        ),
      ],
    );
  }
}

/// 仮定・注意の箇条書き
class _Notes extends StatelessWidget {
  const _Notes({
    required this.title,
    required this.lines,
    this.color = AppColors.border,
  });

  final String title;
  final List<String> lines;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: AppColors.surfaceMuted,
        border: Border.all(color: color),
        borderRadius: BorderRadius.circular(AppSizes.radiusSmall),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(title, style: const TextStyle(fontWeight: FontWeight.w600)),
          for (final line in lines) Text('・$line'),
        ],
      ),
    );
  }
}
