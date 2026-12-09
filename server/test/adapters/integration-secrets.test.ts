import { describe, expect, it } from 'vitest';
import { ExternalApiError } from '../../src/adapters/http.js';
import {
  createIntegrationSecrets,
  createOAuthClientLoader,
  memoryIntegrationSecrets,
  type SecretsClient,
} from '../../src/adapters/integration-secrets.js';

const PREFIX = 'ai-schedule-app/dev/integration/';
const TOKENS = {
  refreshToken: 'REFRESH',
  accessToken: 'ACCESS',
  expiresAt: '2026-12-09T01:00:00.000Z',
};
const awsError = (name: string, httpStatusCode = 400) =>
  Object.assign(new Error(`${name}: arn:…:secret:${PREFIX}user-1/google`), {
    name,
    $metadata: { httpStatusCode },
  });

/** Secrets Manager の代用：名前ごとに値を持ち、呼ばれた操作を記録する */
function fakeSecretsManager(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const calls: { command: string; input: Record<string, unknown> }[] = [];
  let failWith: Error | undefined;
  const client: SecretsClient = {
    async send(command) {
      const name = command.constructor.name;
      const input = (command as { input: Record<string, unknown> }).input;
      calls.push({ command: name, input });
      if (failWith) throw failWith;
      const id = (input.SecretId ?? input.Name) as string;
      if (name === 'CreateSecretCommand') {
        values.set(id, input.SecretString as string);
        return {};
      }
      if (!values.has(id)) throw awsError('ResourceNotFoundException');
      if (name === 'GetSecretValueCommand') return { SecretString: values.get(id) };
      if (name === 'PutSecretValueCommand') values.set(id, input.SecretString as string);
      if (name === 'DeleteSecretCommand') values.delete(id);
      return {};
    },
  };
  return { client, values, calls, fail: (error?: Error) => (failWith = error) };
}
const setup = (initial?: Record<string, string>) => {
  const aws = fakeSecretsManager(initial);
  const secrets = createIntegrationSecrets({
    prefix: PREFIX,
    region: 'ap-northeast-1',
    client: aws.client,
  });
  return { aws, secrets };
};

describe('連携トークンの保管（Secrets Manager）', () => {
  it('名前は「前半＋利用者 ID＋プロバイダー」（DB を見ずに決まる）', () => {
    const { secrets } = setup();
    expect(secrets.name('user-1', 'google')).toBe(`${PREFIX}user-1/google`);
    expect(secrets.name('user-1', 'outlook')).toBe(`${PREFIX}user-1/outlook`);
  });

  it('無ければ作り、あれば書き換える。読むと同じ値が返る', async () => {
    const { aws, secrets } = setup();
    expect(await secrets.get('user-1', 'google')).toBeUndefined();
    await secrets.put('user-1', 'google', TOKENS);
    expect(aws.calls.map((c) => c.command)).toEqual([
      'GetSecretValueCommand',
      'PutSecretValueCommand',
      'CreateSecretCommand',
    ]);
    expect(aws.calls[2]!.input.Name).toBe(`${PREFIX}user-1/google`);
    await secrets.put('user-1', 'google', { ...TOKENS, accessToken: 'ACCESS-2' });
    expect(aws.calls.at(-1)!.command).toBe('PutSecretValueCommand');
    expect(await secrets.get('user-1', 'google')).toEqual({ ...TOKENS, accessToken: 'ACCESS-2' });
  });

  it('update は、あるものだけを書き換える。無ければ作らずに失敗する', async () => {
    const { aws, secrets } = setup();
    const error = await secrets.update('user-1', 'google', TOKENS).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExternalApiError);
    expect(error).toMatchObject({ errorType: 'ResourceNotFoundException' });
    expect(aws.calls.map((c) => c.command)).toEqual(['PutSecretValueCommand']);
    expect(aws.values.size).toBe(0);

    await secrets.put('user-1', 'google', TOKENS);
    await secrets.update('user-1', 'google', { ...TOKENS, accessToken: 'ACCESS-2' });
    expect(aws.calls.at(-1)!.command).toBe('PutSecretValueCommand');
    expect((await secrets.get('user-1', 'google'))!.accessToken).toBe('ACCESS-2');
  });

  it('形の違う値・JSON でない値は、無いのと同じに扱う', async () => {
    const { secrets } = setup({
      [`${PREFIX}user-1/google`]: '{"refreshToken":"R"}',
      [`${PREFIX}user-1/outlook`]: 'not json',
    });
    expect(await secrets.get('user-1', 'google')).toBeUndefined();
    expect(await secrets.get('user-1', 'outlook')).toBeUndefined();
  });

  it('削除は復旧期間なし（すぐ同じ名前で作れる）。無くても成功する', async () => {
    const { aws, secrets } = setup({ [`${PREFIX}user-1/google`]: JSON.stringify(TOKENS) });
    await secrets.delete('user-1', 'google');
    expect(aws.calls[0]).toEqual({
      command: 'DeleteSecretCommand',
      input: { SecretId: `${PREFIX}user-1/google`, ForceDeleteWithoutRecovery: true },
    });
    await expect(secrets.delete('user-1', 'google')).resolves.toBeUndefined();
  });

  it('deleteAll は、その利用者の google・outlook の2つだけを消す（一覧は取らない）', async () => {
    const { aws, secrets } = setup({
      [`${PREFIX}user-1/google`]: JSON.stringify(TOKENS),
      [`${PREFIX}user-2/google`]: JSON.stringify(TOKENS),
    });
    await secrets.deleteAll('user-1');
    expect(aws.calls.map((c) => [c.command, c.input.SecretId]).sort()).toEqual([
      ['DeleteSecretCommand', `${PREFIX}user-1/google`],
      ['DeleteSecretCommand', `${PREFIX}user-1/outlook`],
    ]);
    expect([...aws.values.keys()]).toEqual([`${PREFIX}user-2/google`]);
  });

  it('失敗は ExternalApiError（502）で、文にシークレットの名前（利用者 ID）や値を含まない', async () => {
    const { aws, secrets } = setup();
    aws.fail(awsError('AccessDeniedException'));
    for (const run of [
      () => secrets.get('user-1', 'google'),
      () => secrets.put('user-1', 'google', TOKENS),
      () => secrets.delete('user-1', 'google'),
      () => secrets.deleteAll('user-1'),
    ]) {
      const error = await run().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ExternalApiError);
      expect(error).toMatchObject({
        service: 'secrets-manager',
        errorType: 'AccessDeniedException',
      });
      expect((error as Error).message).not.toMatch(/user-1|REFRESH|ACCESS\b/);
    }
  });
});

describe('メモリの代用', () => {
  it('実物と同じ動き（保存・読み取り・削除・全削除）', async () => {
    const secrets = memoryIntegrationSecrets();
    await secrets.put('u1', 'google', TOKENS);
    await secrets.put('u1', 'outlook', TOKENS);
    await secrets.put('u2', 'google', TOKENS);
    expect(await secrets.get('u1', 'google')).toEqual(TOKENS);
    await secrets.update('u1', 'google', { ...TOKENS, accessToken: 'ACCESS-2' });
    expect((await secrets.get('u1', 'google'))!.accessToken).toBe('ACCESS-2');
    await secrets.delete('u1', 'google');
    expect(await secrets.get('u1', 'google')).toBeUndefined();
    // 無ければ作らない
    await expect(secrets.update('u1', 'google', TOKENS)).rejects.toBeInstanceOf(ExternalApiError);
    expect(await secrets.get('u1', 'google')).toBeUndefined();
    await secrets.deleteAll('u1');
    expect([...secrets.store.keys()]).toEqual([secrets.name('u2', 'google')]);
  });
});

describe('OAuth クライアントの読み込み', () => {
  const NAME = 'ai-schedule-app/google-oauth-client';
  const KEYS = { id: 'GOOGLE_CLIENT_ID', secret: 'GOOGLE_CLIENT_SECRET' };
  const VALUE = JSON.stringify({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' });
  const loaderFor = (initial?: Record<string, string>) => {
    const aws = fakeSecretsManager(initial);
    let time = 0;
    const failures: string[] = [];
    const load = createOAuthClientLoader({
      region: 'ap-northeast-1',
      client: aws.client,
      now: () => time,
      onFailure: (_name, reason) => failures.push(reason),
    });
    return { aws, load, failures, advance: (ms: number) => (time += ms) };
  };

  it('読めたら、再起動まで覚える（読み直さない）', async () => {
    const { aws, load } = loaderFor({ [NAME]: VALUE });
    expect(await load(NAME, KEYS)).toEqual({ clientId: 'id', clientSecret: 'secret' });
    expect(await load(NAME, KEYS)).toEqual({ clientId: 'id', clientSecret: 'secret' });
    expect(aws.calls).toHaveLength(1);
  });

  it('未登録なら undefined。60 秒は読みにいかず、過ぎたらまた読む（登録後は再起動なしで使える）', async () => {
    const { aws, load, failures, advance } = loaderFor();
    expect(await load(NAME, KEYS)).toBeUndefined();
    advance(59_000);
    expect(await load(NAME, KEYS)).toBeUndefined();
    expect(aws.calls).toHaveLength(1);
    aws.values.set(NAME, VALUE);
    advance(1_000);
    expect(await load(NAME, KEYS)).toEqual({ clientId: 'id', clientSecret: 'secret' });
    expect(aws.calls).toHaveLength(2);
    expect(failures).toEqual(['not_found']);
  });

  it('権限なし・キー名の違いも「未設定」として扱い、理由は種類だけを知らせる', async () => {
    const denied = loaderFor();
    denied.aws.fail(awsError('AccessDeniedException'));
    expect(await denied.load(NAME, KEYS)).toBeUndefined();
    expect(denied.failures).toEqual(['AccessDeniedException']);

    const wrong = loaderFor({
      [NAME]: JSON.stringify({ CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: '' }),
    });
    expect(await wrong.load(NAME, KEYS)).toBeUndefined();
    expect(wrong.failures).toEqual(['invalid_shape']);
  });
});
