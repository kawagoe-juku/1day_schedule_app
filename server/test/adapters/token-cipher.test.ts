import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ExternalApiError } from '../../src/adapters/http.js';
import {
  createKmsTokenCipher,
  localTokenCipher,
  tokenAad,
  type KmsClient,
} from '../../src/adapters/token-cipher.js';

const KEY_ARN = 'arn:aws:kms:ap-northeast-1:123456789012:key/11111111-2222-3333-4444-555555555555';
const TOKENS = {
  refreshToken: 'REFRESH-TOKEN-VALUE',
  accessToken: 'ACCESS-TOKEN-VALUE',
  expiresAt: '2026-12-09T01:00:00.000Z',
};
const AAD = tokenAad('user-1', 'google');
const awsError = (name: string, httpStatusCode?: number) =>
  Object.assign(new Error(`${name}: ${KEY_ARN} REFRESH-TOKEN-VALUE`), {
    name,
    $metadata: { httpStatusCode },
  });

/**
 * KMS の代用：データキーを「マスターキー」で包んで返し、包んだものを戻す。呼ばれた内容を記録する。
 * 実物と同じく、包んだデータキーが壊れていれば InvalidCiphertextException
 */
function fakeKms() {
  const master = randomBytes(32);
  const calls: { command: string; input: Record<string, unknown> }[] = [];
  const dataKeys: Buffer[] = [];
  let failWith: Error | undefined;
  const client: KmsClient = {
    async send(command) {
      const name = command.constructor.name;
      const input = (command as { input: Record<string, unknown> }).input;
      calls.push({ command: name, input });
      if (failWith) throw failWith;
      if (name === 'GenerateDataKeyCommand') {
        const key = randomBytes(32);
        dataKeys.push(Buffer.from(key));
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', master, iv);
        const body = Buffer.concat([cipher.update(key), cipher.final()]);
        return {
          // 返したバッファは、呼び出し側が消す（ゼロで埋める）ので、控えとは別のものを渡す
          Plaintext: new Uint8Array(key),
          CiphertextBlob: new Uint8Array(Buffer.concat([iv, cipher.getAuthTag(), body])),
        };
      }
      try {
        const blob = Buffer.from(input.CiphertextBlob as Uint8Array);
        const decipher = createDecipheriv('aes-256-gcm', master, blob.subarray(0, 12)).setAuthTag(
          blob.subarray(12, 28),
        );
        const key = Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]);
        return { Plaintext: new Uint8Array(key) };
      } catch {
        throw awsError('InvalidCiphertextException', 400);
      }
    },
  };
  return { client, calls, dataKeys, fail: (error?: Error) => (failWith = error) };
}
const setup = () => {
  const kms = fakeKms();
  const cipher = createKmsTokenCipher({
    keyId: KEY_ARN,
    region: 'ap-northeast-1',
    client: kms.client,
  });
  return { kms, cipher };
};
/** 保存した形の n 番目の部分を、1文字だけ書き換える */
const tamper = (blob: string, index: number) => {
  const parts = blob.split('.');
  const part = parts[index]!;
  parts[index] = (part[0] === 'A' ? 'B' : 'A') + part.slice(1);
  return parts.join('.');
};

describe('トークンの暗号化（KMS のデータキー＋AES-256-GCM）', () => {
  it('暗号化して復号すると、元に戻る。保存する形は v1.<データキー>.<IV>.<暗号文>.<タグ>', async () => {
    const { cipher } = setup();
    const blob = await cipher.encrypt(TOKENS, AAD);
    const parts = blob.split('.');
    expect(parts).toHaveLength(5);
    expect(parts[0]).toBe('v1');
    expect(blob).toMatch(/^v1(\.[A-Za-z0-9_-]+){4}$/);
    expect(Buffer.from(parts[2]!, 'base64url')).toHaveLength(12);
    expect(Buffer.from(parts[4]!, 'base64url')).toHaveLength(16);
    expect(await cipher.decrypt(blob, AAD)).toEqual(TOKENS);
  });

  it('保存する値に、平文のトークン・データキーが入らない。同じ入力でも毎回違う値になる', async () => {
    const { kms, cipher } = setup();
    const first = await cipher.encrypt(TOKENS, AAD);
    const second = await cipher.encrypt(TOKENS, AAD);
    expect(first).not.toBe(second);
    expect(first.split('.')[2]).not.toBe(second.split('.')[2]);
    const decoded = first
      .split('.')
      .map((part) => Buffer.from(part, 'base64url').toString('latin1'))
      .join('|');
    for (const secret of [TOKENS.refreshToken, TOKENS.accessToken, 'refreshToken']) {
      expect(first).not.toContain(secret);
      expect(decoded).not.toContain(secret);
    }
    expect(kms.dataKeys).toHaveLength(2);
    for (const key of kms.dataKeys) {
      expect(first).not.toContain(key.toString('base64url'));
      expect(decoded).not.toContain(key.toString('latin1'));
    }
  });

  it('KMS には、鍵・AES_256・固定の暗号化コンテキストだけを渡す（利用者 ID・トークンを渡さない）', async () => {
    const { kms, cipher } = setup();
    const blob = await cipher.encrypt(TOKENS, AAD);
    await cipher.decrypt(blob, AAD);
    expect(kms.calls.map((c) => c.command)).toEqual(['GenerateDataKeyCommand', 'DecryptCommand']);
    expect(kms.calls[0]!.input).toEqual({
      KeyId: KEY_ARN,
      KeySpec: 'AES_256',
      EncryptionContext: { purpose: 'calendar-token' },
    });
    expect(Object.keys(kms.calls[1]!.input).sort()).toEqual([
      'CiphertextBlob',
      'EncryptionContext',
      'KeyId',
    ]);
    expect(kms.calls[1]!.input).toMatchObject({
      KeyId: KEY_ARN,
      EncryptionContext: { purpose: 'calendar-token' },
    });
    expect(JSON.stringify(kms.calls.map((c) => c.input.EncryptionContext))).not.toContain('user-1');
  });

  it('AAD が違う（別の利用者・別の連携先の行へ写した）と、復号できない', async () => {
    const { cipher } = setup();
    const blob = await cipher.encrypt(TOKENS, AAD);
    expect(await cipher.decrypt(blob, tokenAad('user-2', 'google'))).toBeUndefined();
    expect(await cipher.decrypt(blob, tokenAad('user-1', 'outlook'))).toBeUndefined();
  });

  it('どの部分を1文字書き換えても、復号できない（例外にしない）', async () => {
    const { cipher } = setup();
    const blob = await cipher.encrypt(TOKENS, AAD);
    for (const index of [1, 2, 3, 4]) {
      expect(await cipher.decrypt(tamper(blob, index), AAD), `part ${index}`).toBeUndefined();
    }
    // 別の暗号文の部分と入れ替えても同じ
    const other = (await cipher.encrypt(TOKENS, AAD)).split('.');
    const mixed = blob.split('.');
    mixed[3] = other[3]!;
    expect(await cipher.decrypt(mixed.join('.'), AAD)).toBeUndefined();
  });

  it('v1 以外・形の違う値は、KMS を呼ばずに undefined', async () => {
    const { kms, cipher } = setup();
    const blob = await cipher.encrypt(TOKENS, AAD);
    kms.calls.length = 0;
    for (const value of [
      '',
      'not-a-token',
      blob.replace(/^v1/, 'v2'),
      blob.split('.').slice(0, 4).join('.'),
      `${blob}.extra`,
      'v1....',
    ]) {
      expect(await cipher.decrypt(value, AAD), value.slice(0, 12)).toBeUndefined();
    }
    expect(kms.calls).toEqual([]);
  });

  it('タグ・IV の長さが違う値、base64url でない部分・空の本文は、KMS を呼ばずに undefined', async () => {
    const { kms, cipher } = setup();
    const local = localTokenCipher();
    for (const target of [cipher, local]) {
      const blob = await target.encrypt(TOKENS, AAD);
      const [version, wrappedKey, iv, body, tag] = blob.split('.') as [
        string,
        string,
        string,
        string,
        string,
      ];
      const cut = (part: string, bytes: number) =>
        Buffer.from(part, 'base64url').subarray(0, bytes).toString('base64url');
      const longIv = Buffer.concat([Buffer.from(iv, 'base64url'), Buffer.alloc(4)]).toString(
        'base64url',
      );
      kms.calls.length = 0;
      const cases: [string, string[]][] = [
        ['タグ 4 バイト', [version, wrappedKey, iv, body, cut(tag, 4)]],
        ['タグ 12 バイト', [version, wrappedKey, iv, body, cut(tag, 12)]],
        ['IV 11 バイト', [version, wrappedKey, cut(iv, 11), body, tag]],
        ['IV 16 バイト', [version, wrappedKey, longIv, body, tag]],
        ['データキーが base64url でない', [version, '!!!', iv, body, tag]],
        ['本文が base64url でない', [version, wrappedKey, iv, '!!!', tag]],
      ];
      for (const [name, parts] of cases) {
        expect(await target.decrypt(parts.join('.'), AAD), name).toBeUndefined();
      }
      // 本文が空（区切りだけ）の値
      expect(await target.decrypt(`${version}.${wrappedKey}.${iv}..${tag}`, AAD)).toBeUndefined();
      expect(kms.calls).toEqual([]);
      // 元の値は読める
      expect(await target.decrypt(blob, AAD)).toEqual(TOKENS);
    }
  });

  it('中身がトークンの形でなければ undefined', async () => {
    const { cipher } = setup();
    const blob = await cipher.encrypt({ ...TOKENS, expiresAt: 'いつか' } as typeof TOKENS, AAD);
    expect(await cipher.decrypt(blob, AAD)).toBeUndefined();
  });

  it('4KB を超えるトークンも通る（KMS で直接は包まない）', async () => {
    const { kms, cipher } = setup();
    const large = { ...TOKENS, accessToken: 'a'.repeat(6000), refreshToken: 'r'.repeat(3000) };
    const blob = await cipher.encrypt(large, AAD);
    expect(await cipher.decrypt(blob, AAD)).toEqual(large);
    // KMS が受け取るのは、包んだデータキーだけ
    expect((kms.calls[1]!.input.CiphertextBlob as Uint8Array).length).toBeLessThan(100);
  });

  it('KMS の失敗は ExternalApiError（502）で、文に鍵の ARN・トークンを含まない', async () => {
    const { kms, cipher } = setup();
    const blob = await cipher.encrypt(TOKENS, AAD);
    for (const [error, expected] of [
      [awsError('AccessDeniedException', 400), { kind: 'http', status: 400 }],
      [awsError('KMSInternalException', 500), { kind: 'http', status: 500 }],
      [awsError('TimeoutError'), { kind: 'network' }],
    ] as const) {
      kms.fail(error);
      for (const run of [() => cipher.encrypt(TOKENS, AAD), () => cipher.decrypt(blob, AAD)]) {
        const thrown = await run().catch((e: unknown) => e);
        expect(thrown).toBeInstanceOf(ExternalApiError);
        expect(thrown).toMatchObject({ service: 'kms', errorType: error.name, ...expected });
        expect((thrown as Error).message).not.toMatch(/arn:|REFRESH|ACCESS-TOKEN|user-1/);
      }
    }
    expect((await cipher.encrypt(TOKENS, AAD).catch((e: Error) => e.message)) as string).toBe(
      'kms.generateDataKey failed: network',
    );
  });

  it('この鍵で包んだものでないデータキー（IncorrectKeyException）も、読めない値として扱う', async () => {
    const { kms, cipher } = setup();
    const blob = await cipher.encrypt(TOKENS, AAD);
    kms.fail(awsError('IncorrectKeyException', 400));
    expect(await cipher.decrypt(blob, AAD)).toBeUndefined();
  });

  it('復号の打ち切りの合図を、KMS の呼び出しに渡す（打ち切られたら例外。値は返さない）', async () => {
    const { cipher } = setup();
    const blob = await cipher.encrypt(TOKENS, AAD);
    const seen: (AbortSignal | undefined)[] = [];
    const aborting = createKmsTokenCipher({
      keyId: KEY_ARN,
      region: 'ap-northeast-1',
      client: {
        send: (_command, options) => {
          seen.push(options?.abortSignal);
          // 実物の SDK と同じく、打ち切られたら AbortError で失敗する
          return new Promise((_resolve, reject) => {
            options?.abortSignal?.addEventListener('abort', () =>
              reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' })),
            );
          });
        },
      },
    });
    const controller = new AbortController();
    const pending = aborting.decrypt(blob, AAD, controller.signal).catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    expect(await pending).toMatchObject({ service: 'kms', operation: 'decrypt' });
    expect(seen).toEqual([controller.signal]);
  });

  it('データキーを返さない応答は、形の違いとして失敗する', async () => {
    const cipher = createKmsTokenCipher({
      keyId: KEY_ARN,
      region: 'ap-northeast-1',
      client: { send: async () => ({}) },
    });
    await expect(cipher.encrypt(TOKENS, AAD)).rejects.toMatchObject({ kind: 'invalid_response' });
  });
});

describe('手元の鍵での代用（モック・テスト用）', () => {
  it('同じ鍵なら元に戻る。AAD 違い・書き換え・別の鍵（再起動のあと）では読めない', async () => {
    const cipher = localTokenCipher();
    const blob = await cipher.encrypt(TOKENS, AAD);
    expect(blob).toMatch(/^v1(\.[A-Za-z0-9_-]+){4}$/);
    expect(blob).not.toContain(TOKENS.refreshToken);
    expect(await cipher.decrypt(blob, AAD)).toEqual(TOKENS);
    expect(await cipher.decrypt(blob, tokenAad('user-2', 'google'))).toBeUndefined();
    expect(await cipher.decrypt(tamper(blob, 3), AAD)).toBeUndefined();
    expect(await localTokenCipher().decrypt(blob, AAD)).toBeUndefined();
    expect(await cipher.decrypt('broken', AAD)).toBeUndefined();
  });
});
