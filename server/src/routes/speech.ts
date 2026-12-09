/**
 * 音声認識の API（準備のみ）。録音データは保存せず、外部にも送らない。
 * Feature Flag（FEATURE_VOICE_INPUT）が ON のときの処理は、まだ無い（ON でも 501 を返す）。
 */
import type { FastifyInstance } from 'fastify';
import { featureDisabled, unauthorized } from '../errors.js';
import { assertFeatureEnabled, type FeatureConfig } from '../features.js';

/** 録音データの上限（最大1分・2MB 程度） */
const MAX_AUDIO_BYTES = 2 * 1024 * 1024;

export async function speechRoutes(
  app: FastifyInstance,
  opts: { config: FeatureConfig },
): Promise<void> {
  // multipart を受け付けるのは、このルートだけ（ほかの API には広げない）。中身は使わずに捨てる
  app.addContentTypeParser(
    'multipart/form-data',
    { parseAs: 'buffer', bodyLimit: MAX_AUDIO_BYTES },
    (_request, _body, done) => done(null, undefined),
  );

  app.post('/api/speech/transcribe', async (request) => {
    if (!request.user) throw unauthorized();
    assertFeatureEnabled(opts.config, 'voiceInput');
    throw featureDisabled();
  });
}
