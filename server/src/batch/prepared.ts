/**
 * 準備のみの定期処理（運行情報の監視・出発アラートの段階通知）。
 * 処理の入口だけを置く。起動の仕組み（スケジュール）は無く、外部にも問い合わせない。
 * Feature Flag が ON のときの処理は、まだ無い。
 */
import { isFeatureEnabled, type FeatureConfig, type FeatureName } from '../features.js';

/** 何もしなかった理由。disabled：Flag が OFF ／ not_implemented：ON だが処理が無い */
export interface PreparedResult {
  skipped: true;
  reason: 'disabled' | 'not_implemented';
}

const prepared =
  (feature: FeatureName) =>
  async (config: FeatureConfig): Promise<PreparedResult> => ({
    skipped: true,
    reason: isFeatureEnabled(config, feature) ? 'not_implemented' : 'disabled',
  });

/** 運行情報の監視（FEATURE_OPERATION_MONITORING） */
export const runOperationMonitoring = prepared('operationMonitoring');
/** 出発アラートの段階通知（FEATURE_STAGED_NOTIFICATION） */
export const runStagedNotification = prepared('stagedNotification');
