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
  it('名前は「前半＋利用者 ID＋プロバイダー＋連携ごとの乱数」。連携のたびに別の名前になる', () => {
    const { secrets } = setup();
    const first = secrets.newName('user-1', 'google');
    expect(first).toMatch(/^ai-schedule-app\/dev\/integration\/user-1\/google\/[0-9a-f-]{36}$/);
    expect(secrets.newName('user-1', 'google')).not.toBe(first);
    expect(secrets.newName('user-1', 'outlook')).toContain(`${PREFIX}user-1/outlook/`);
  });

  it('create は新しく作り、update は書き換える。読むと同じ値が返る', async () => {
    const { aws, secrets } = setup();
    const name = secrets.newName('user-1', 'google');
    expect(await secrets.get(name)).toBeUndefined();
    await secrets.create(name, TOKENS);
    expect(aws.calls.map((c) => c.command)).toEqual([
      'GetSecretValueCommand',
      'CreateSecretCommand',
    ]);
    expect(aws.calls[1]!.input.Name).toBe(name);
    await secrets.update(name, { ...TOKENS, accessToken: 'ACCESS-2' });
    expect(aws.calls.at(-1)!.command).toBe('PutSecretValueCommand');
    expect(await secrets.get(name)).toEqual({ ...TOKENS, accessToken: 'ACCESS-2' });
  });

  it('update は、無ければ作らずに失敗する（消したあとに遅れて届いた更新を捨てる）', async () => {
    const { aws, secrets } = setup();
    const name = secrets.newName('user-1', 'google');
    const error = await secrets.update(name, TOKENS).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExternalApiError);
    expect(error).toMatchObject({ errorType: 'ResourceNotFoundException' });
    expect(aws.calls.map((c) => c.command)).toEqual(['PutSecretValueCommand']);
    expect(aws.values.size).toBe(0);
  });

  it('形の違う値・JSON でない値は、無いのと同じに扱う', async () => {
    const { secrets } = setup({
      [`${PREFIX}user-1/google/a`]: '{"refreshToken":"R"}',
      [`${PREFIX}user-1/outlook/b`]: 'not json',
    });
    expect(await secrets.get(`${PREFIX}user-1/google/a`)).toBeUndefined();
    expect(await secrets.get(`${PREFIX}user-1/outlook/b`)).toBeUndefined();
  });

  it('削除は復旧期間なしで、その名前だけを消す。無くても成功する', async () => {
    const name = `${PREFIX}user-1/google/a`;
    const other = `${PREFIX}user-1/google/b`;
    const { aws, secrets } = setup({
      [name]: JSON.stringify(TOKENS),
      [other]: JSON.stringify(TOKENS),
    });
    await secrets.delete(name);
    expect(aws.calls[0]).toEqual({
      command: 'DeleteSecretCommand',
      input: { SecretId: name, ForceDeleteWithoutRecovery: true },
    });
    await expect(secrets.delete(name)).resolves.toBeUndefined();
    expect([...aws.values.keys()]).toEqual([other]);
    // 一覧を取る操作は使わない（権限を足さない）
    expect(aws.calls.every((c) => c.command === 'DeleteSecretCommand')).toBe(true);
  });

  it('失敗は ExternalApiError（502）で、文にシークレットの名前（利用者 ID）や値を含まない', async () => {
    const { aws, secrets } = setup();
    const name = secrets.newName('user-1', 'google');
    aws.fail(awsError('AccessDeniedException'));
    for (const run of [
      () => secrets.get(name),
      () => secrets.create(name, TOKENS),
      () => secrets.update(name, TOKENS),
      () => secrets.delete(name),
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
  it('実物と同じ動き（作成・読み取り・書き換え・削除。無ければ書き換えない）', async () => {
    const secrets = memoryIntegrationSecrets();
    const first = secrets.newName('u1', 'google');
    const second = secrets.newName('u1', 'google');
    expect(first).not.toBe(second);
    await secrets.create(first, TOKENS);
    await secrets.create(second, TOKENS);
    await secrets.update(first, { ...TOKENS, accessToken: 'ACCESS-2' });
    expect((await secrets.get(first))!.accessToken).toBe('ACCESS-2');
    await secrets.delete(first);
    expect(await secrets.get(first)).toBeUndefined();
    await expect(secrets.update(first, TOKENS)).rejects.toBeInstanceOf(ExternalApiError);
    expect([...secrets.store.keys()]).toEqual([second]);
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
