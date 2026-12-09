import { describe, expect, it } from 'vitest';
import {
  createOAuthClientLoader,
  type SecretsClient,
} from '../../src/adapters/integration-secrets.js';

const PREFIX = 'ai-schedule-app/dev/integration/';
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
      if (!values.has(id)) throw awsError('ResourceNotFoundException');
      return { SecretString: values.get(id) };
    },
  };
  return { client, values, calls, fail: (error?: Error) => (failWith = error) };
}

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
