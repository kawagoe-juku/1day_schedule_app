import { afterEach, describe, expect, it, vi } from 'vitest';
import { runOperationMonitoring, runStagedNotification } from '../../src/batch/prepared.js';
import { loadConfig } from '../../src/config.js';

afterEach(() => vi.unstubAllGlobals());

describe('準備のみの定期処理', () => {
  it.each([
    ['運行情報の監視', runOperationMonitoring, 'FEATURE_OPERATION_MONITORING'],
    ['出発アラートの段階通知', runStagedNotification, 'FEATURE_STAGED_NOTIFICATION'],
  ] as const)(
    '%s は、Flag が OFF でも ON でも何もしない（外部を呼ばない）',
    async (_name, run, flag) => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      expect(await run(loadConfig({}))).toEqual({ skipped: true, reason: 'disabled' });
      expect(await run(loadConfig({ [flag]: 'true' }))).toEqual({
        skipped: true,
        reason: 'not_implemented',
      });
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
