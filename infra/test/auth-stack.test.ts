import { readFileSync } from 'node:fs';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { AuthStack } from '../lib/auth-stack.js';
import { STAGES } from '../lib/config.js';

const synth = (stage: keyof typeof STAGES) =>
  Template.fromStack(
    new AuthStack(new App(), `Test-${stage}-Auth`, {
      config: STAGES[stage],
      env: { account: '123456789012', region: 'ap-northeast-1' },
    }),
  );

describe('AuthStack', () => {
  it('メールアドレスでサインインし、パスワードは8文字以上・大小英字・数字', () => {
    synth('dev').hasResourceProperties('AWS::Cognito::UserPool', {
      UsernameAttributes: ['email'],
      AutoVerifiedAttributes: ['email'],
      UsernameConfiguration: { CaseSensitive: false },
      Policies: {
        PasswordPolicy: Match.objectLike({
          MinimumLength: 8,
          RequireLowercase: true,
          RequireUppercase: true,
          RequireNumbers: true,
          RequireSymbols: false,
        }),
      },
      AccountRecoverySetting: { RecoveryMechanisms: [{ Name: 'verified_email', Priority: 1 }] },
      EmailConfiguration: { EmailSendingAccount: 'COGNITO_DEFAULT' },
      UserPoolTier: 'ESSENTIALS',
      UserAttributeUpdateSettings: { AttributesRequireVerificationBeforeUpdate: ['email'] },
    });
  });

  it('Web 用クライアントはシークレットなし・SRP・トークン取り消し有効・リフレッシュ1日', () => {
    const t = synth('dev');
    const [client] = Object.values(t.findResources('AWS::Cognito::UserPoolClient')) as {
      Properties: {
        ExplicitAuthFlows: string[];
        CallbackURLs?: unknown;
        AllowedOAuthFlowsUserPoolClient?: boolean;
      };
    }[];
    // SRP とトークン更新以外の認証方式（パスワードの平文送信など）を許可していない
    expect([...client!.Properties.ExplicitAuthFlows].sort()).toEqual([
      'ALLOW_REFRESH_TOKEN_AUTH',
      'ALLOW_USER_SRP_AUTH',
    ]);
    expect(client!.Properties.CallbackURLs).toBeUndefined();
    expect(client!.Properties.AllowedOAuthFlowsUserPoolClient ?? false).toBe(false);
    t.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      GenerateSecret: false,
      PreventUserExistenceErrors: 'ENABLED',
      EnableTokenRevocation: true,
      AccessTokenValidity: 60,
      IdTokenValidity: 60,
      RefreshTokenValidity: 43200,
      TokenValidityUnits: { AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'minutes' },
    });
  });

  it('dev は削除可能、stg・prod は削除保護あり', () => {
    synth('dev').hasResource('AWS::Cognito::UserPool', { DeletionPolicy: 'Delete' });
    for (const stage of ['stg', 'prod'] as const) {
      const t = synth(stage);
      t.hasResource('AWS::Cognito::UserPool', { DeletionPolicy: 'Retain' });
      t.hasResourceProperties('AWS::Cognito::UserPool', { DeletionProtection: 'ACTIVE' });
    }
  });

  it('ID を SSM パラメータに保存する', () => {
    const names = Object.values(synth('dev').findResources('AWS::SSM::Parameter')).map(
      (r) => (r as { Properties: { Name: string } }).Properties.Name,
    );
    expect(names.sort()).toEqual([
      '/schedule-app/dev/auth/user-pool-id',
      '/schedule-app/dev/auth/web-client-id',
    ]);
  });

  /**
   * リフレッシュトークンを 1日 → 30日にした変更（2026-12-09）が、利用者プールの置き換えや
   * クライアント ID の変化を起こさないことを、変更前のテンプレート（fixtures。変更前のコードで出力したもの）との
   * 差分で確かめる。差分は UserPoolClient の RefreshTokenValidity の1か所だけ（CloudFormation では置き換えなしの更新）。
   * 以後、Auth スタックを意図して変えるときは、その差分をここに足して、置き換えにならないことを確かめる
   */
  it.each(['dev', 'prod'] as const)(
    '%s：変更前のテンプレートとの差分は、UserPoolClient の RefreshTokenValidity だけ',
    (stage) => {
      const before = JSON.parse(
        readFileSync(
          new URL(`./fixtures/auth-stack-${stage}.refresh-1day.json`, import.meta.url),
          'utf8',
        ),
      ) as Record<string, unknown>;
      const after = synth(stage).toJSON() as Record<string, unknown>;
      /** 値の違う場所（パス）を、葉まで下りて集める */
      const diff = (a: unknown, b: unknown, path: string): string[] => {
        if (JSON.stringify(a) === JSON.stringify(b)) return [];
        const isObject = (v: unknown): v is Record<string, unknown> =>
          typeof v === 'object' && v !== null && !Array.isArray(v);
        if (!isObject(a) || !isObject(b)) return [path];
        return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) =>
          diff(a[key], b[key], path ? `${path}.${key}` : key),
        );
      };
      const resources = after.Resources as Record<string, { Type: string; Properties: object }>;
      const idOf = (type: string) => {
        const ids = Object.keys(resources).filter((id) => resources[id]!.Type === type);
        expect(ids).toHaveLength(1);
        return ids[0]!;
      };
      const clientId = idOf('AWS::Cognito::UserPoolClient');
      expect(diff(before, after, '')).toEqual([
        `Resources.${clientId}.Properties.RefreshTokenValidity`,
      ]);
      // 念のため：利用者プールの定義・論理 ID、クライアントの論理 ID は同じ
      const beforeResources = before.Resources as typeof resources;
      const poolId = idOf('AWS::Cognito::UserPool');
      expect(beforeResources[poolId]).toEqual(resources[poolId]);
      expect(Object.keys(beforeResources).sort()).toEqual(Object.keys(resources).sort());
      expect(beforeResources[clientId]!.Properties).toMatchObject({ RefreshTokenValidity: 1440 });
      expect(resources[clientId]!.Properties).toMatchObject({
        RefreshTokenValidity: 43200,
        TokenValidityUnits: { RefreshToken: 'minutes' },
      });
    },
  );
});
