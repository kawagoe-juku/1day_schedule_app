/// 計画の API の応答（JSON）を作る、テスト用の部品。時刻は UTC で書く（画面は日本時間で出す）。
library;

import 'package:dio/dio.dart';

import '../api/fake_http_adapter.dart';

/// 計画を返す応答（生成は 201、それ以外は 200）。
ResponseBody planResponse(RequestOptions request, Map<String, Object?> plan) =>
    FakeHttpAdapter.jsonResponse(
      request.uri.path == '/agent/plans' ? 201 : 200,
      plan,
    );

Map<String, Object?> itemJson(
  int id,
  String type,
  String start,
  String end, {
  String? title,
  String? sourceId,
  Map<String, Object?> extra = const {},
}) => {
  'id': id,
  'sequence': id,
  'itemType': type,
  'slotType': 'MAIN',
  'startTime': '2026-11-12T$start:00Z',
  'endTime': '2026-11-12T$end:00Z',
  'title': ?title,
  'sourceId': ?sourceId,
  ...extra,
};

Map<String, Object?> clarificationJson({
  String kind = 'question',
  int token = 1,
  int count = 1,
  String question = '「打ち合わせ」について、開始の時刻を教えてください',
  List<Map<String, Object?>> options = const [],
  bool? allowFreeText,
}) => {
  'kind': kind,
  'token': token,
  'question': question,
  'count': count,
  'maxCount': 2,
  'options': options,
  if (kind == 'selection')
    'limits': {
      'maxErrands': 5,
      'maxStops': 5,
      'minTotal': 1,
      'gapMinutes': 180,
    },
  'allowFreeText': allowFreeText ?? kind != 'selection',
};

Map<String, Object?> planJson({
  int id = 12,
  String status = 'completed',
  List<Map<String, Object?>> items = const [],
  Map<String, Object?>? clarification,
  List<String> assumptions = const [],
  List<String> warnings = const [],
  List<Map<String, Object?>>? purchaseItems,
  int used = 3,
  String resetAt = '2099-01-01T15:00:00Z',
}) => {
  'id': id,
  'status': status,
  'inputText': '明日、東京駅に13時に待ち合わせ',
  'targetDate': '2026-11-12',
  if (items.isNotEmpty) ...{
    'departureTime': items.first['startTime'],
    'returnTime': items.last['endTime'],
  },
  'purchaseItems': ?purchaseItems,
  'clarification': ?clarification,
  'assumptions': assumptions,
  'warnings': warnings,
  'items': items,
  'quota': {'used': used, 'limit': 20, 'resetAt': resetAt},
  'createdAt': '2026-11-11T03:00:00Z',
  'updatedAt': '2026-11-11T03:00:00Z',
};
