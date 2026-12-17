import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ContainerImage } from 'aws-cdk-lib/aws-ecs';
import { describe, expect, it } from 'vitest';
import { AppStack } from '../lib/app-stack.js';
import { AuthStack } from '../lib/auth-stack.js';
import { CertificateStack } from '../lib/certificate-stack.js';
import {
  BEDROCK_DECIDE_MODEL_ID,
  BEDROCK_MODEL_ID,
  STAGES,
  type StageConfig,
} from '../lib/config.js';
import { DataStack } from '../lib/data-stack.js';
import { NetworkStack } from '../lib/network-stack.js';

const env = { account: '123456789012', region: 'ap-northeast-1' };
const hostedZoneId = 'Z0000000000000000000';

const synth = (stage: keyof typeof STAGES, config: StageConfig = STAGES[stage]) => {
  const app = new App();
  const network = new NetworkStack(app, `T-${stage}-Network`, {
    config,
    eipAllocationIds: ['eipalloc-1', 'eipalloc-2'],
    cloudFrontPrefixListId: 'pl-test',
    env,
  });
  const data = new DataStack(app, `T-${stage}-Data`, {
    config,
    vpc: network.vpc,
    dbSecurityGroup: network.dbSecurityGroup,
    env,
  });
  const auth = new AuthStack(app, `T-${stage}-Auth`, { config, env });
  const cert = new CertificateStack(app, `T-${stage}-CertAlb`, {
    config,
    purpose: 'alb',
    hostedZoneId,
    env,
  });
  const stack = new AppStack(app, `T-${stage}-App`, {
    config,
    vpc: network.vpc,
    albSecurityGroup: network.albSecurityGroup,
    appSecurityGroup: network.appSecurityGroup,
    certificate: cert.certificate,
    dbSecret: data.dbSecret,
    externalSecrets: data.externalSecrets,
    userPool: auth.userPool,
    webClient: auth.webClient,
    logsBucket: data.logsBucket,
    image: ContainerImage.fromRegistry('public.ecr.aws/docker/library/node:22-slim'),
    hostedZoneId,
    env,
  });
  return Template.fromStack(stack);
};

type Statement = { Action: string | string[]; Resource: unknown };
const policies = (t: Template) =>
  Object.values(t.findResources('AWS::IAM::Policy')) as {
    Properties: { Roles: { Ref: string }[]; PolicyDocument: { Statement: Statement[] } };
  }[];

describe('AppStack', () => {
  const dev = synth('dev');
  const prod = synth('prod');

  it('タスクは ARM64・0.25 vCPU・0.5 GB', () => {
    dev.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Cpu: '256',
      Memory: '512',
      RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
      RequiresCompatibilities: ['FARGATE'],
    });
  });

  it('コンテナは 3000 番で待ち受け、DB と外部 API キーは Secrets Manager から注入する', () => {
    const td = Object.values(dev.findResources('AWS::ECS::TaskDefinition'))[0] as {
      Properties: {
        ContainerDefinitions: {
          PortMappings: { ContainerPort: number }[];
          Environment: { Name: string; Value?: unknown }[];
          Secrets: { Name: string }[];
        }[];
      };
    };
    const c = td.Properties.ContainerDefinitions[0]!;
    const envOf = (name: string) => c.Environment.find((e) => e.Name === name)?.Value;
    expect(c.PortMappings[0]!.ContainerPort).toBe(3000);
    expect(c.Secrets.map((s) => s.Name).sort()).toEqual([
      'DB_HOST',
      'DB_PASSWORD',
      'DB_USER',
      'GOOGLE_MAPS_BROWSER_KEY',
      'GOOGLE_MAPS_SERVER_KEY',
      'NAVITIME_RAPIDAPI_KEY',
    ]);
    const envNames = c.Environment.map((e) => e.Name);
    expect(envNames).toEqual(
      expect.arrayContaining([
        'NODE_ENV',
        'PORT',
        'COGNITO_USER_POOL_ID',
        'COGNITO_WEB_CLIENT_ID',
        'BEDROCK_MODEL_ID',
        'BEDROCK_DECIDE_MODEL_ID',
        'DB_NAME',
        'DB_MIGRATE_ON_START',
      ]),
    );
    // AI のモデル：読み取りと、判断（AI②）で別のモデルを渡す。値は config の定数と同じ
    const envValue = (name: string) => c.Environment.find((e) => e.Name === name)?.Value;
    expect(envValue('BEDROCK_MODEL_ID')).toBe(BEDROCK_MODEL_ID);
    expect(envValue('BEDROCK_DECIDE_MODEL_ID')).toBe(BEDROCK_DECIDE_MODEL_ID);
    // 起動時にマイグレーションを適用する（'true' 以外だと、取り込んでもテーブルが作られない）
    expect(c.Environment.find((e) => e.Name === 'DB_MIGRATE_ON_START')?.Value).toBe('true');
    // パスワードなどの値を環境変数に直接書いていない
    expect(envNames.some((n) => /PASSWORD|KEY$/.test(n))).toBe(false);
    // カレンダー連携：OAuth クライアントは名前だけを渡す（ECS の secrets で注入すると、未登録のときに起動できない）
    expect(envOf('PUBLIC_BASE_URL')).toBe('https://dev.super-ai-schedule-app.com');
    // トークンの暗号化に使う鍵は ARN で渡す（鍵そのものは KMS の外に出ない）
    const [keyId] = Object.keys(dev.findResources('AWS::KMS::Key'));
    expect(c.Environment.find((e) => e.Name === 'INTEGRATION_KMS_KEY_ID')?.Value).toEqual({
      'Fn::GetAtt': [keyId, 'Arn'],
    });
    expect(envNames).not.toContain('INTEGRATION_SECRET_PREFIX');
    expect(envOf('GOOGLE_OAUTH_SECRET_NAME')).toBe('ai-schedule-app/google-oauth-client');
    expect(envOf('MS_OAUTH_SECRET_NAME')).toBe('ai-schedule-app/microsoft-oauth-client');
  });

  // サーバのタスクロール（アプリ自身の権限）に付いた文
  const taskRoleStatements = (t: Template) => {
    const taskDef = Object.values(t.findResources('AWS::ECS::TaskDefinition')).find((td) =>
      (td as { Properties: { Family: string } }).Properties.Family.endsWith('-server'),
    ) as { Properties: { TaskRoleArn: { 'Fn::GetAtt': [string, string] } } };
    const taskRoleId = taskDef.Properties.TaskRoleArn['Fn::GetAtt'][0];
    return policies(t)
      .filter((p) => p.Properties.Roles.some((r) => r.Ref === taskRoleId))
      .flatMap((p) => p.Properties.PolicyDocument.Statement);
  };

  it('タスクロールは Bedrock（jp. の Claude）・カレンダー連携（OAuth クライアントの読み取りと鍵）・ECS Exec 用の通信だけ', () => {
    const statements = taskRoleStatements(dev);
    const actions = statements.flatMap((s) => s.Action);
    // ECS Exec を有効にすると、CDK が通信（ssmmessages）の権限を付ける
    expect(actions.every((a) => /^(bedrock|ssmmessages|secretsmanager|kms):/.test(a))).toBe(true);
    const bedrock = statements.find((s) => JSON.stringify(s.Action).includes('bedrock'))!;
    expect(bedrock.Action).toEqual([
      'bedrock:InvokeModel',
      'bedrock:InvokeModelWithResponseStream',
    ]);
    const resources = JSON.stringify(bedrock.Resource);
    expect(resources).toContain('inference-profile/jp.anthropic.*');
    expect(resources).toContain('arn:aws:bedrock:ap-northeast-1::foundation-model/anthropic.*');
    expect(resources).toContain('arn:aws:bedrock:ap-northeast-3::foundation-model/anthropic.*');
    expect(resources).not.toMatch(/bedrock:\*:|inference-profile\/\*"/); // 全リージョン・全プロファイルを許可していない
  });

  it('タスクロールが触れるシークレットは、OAuth クライアント2つ（読むだけ）だけ。integration/ 以下の権限は無い', () => {
    const arn = (name: string) =>
      `arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:${name}`;
    const secretStatements = (t: Template) =>
      taskRoleStatements(t)
        .filter((s) => JSON.stringify(s.Action).includes('secretsmanager:'))
        .map((s) => ({ actions: [s.Action].flat().sort(), resources: [s.Resource].flat() }));
    expect(secretStatements(dev)).toEqual([
      {
        actions: ['secretsmanager:GetSecretValue'],
        resources: [
          arn('ai-schedule-app/google-oauth-client-??????'),
          arn('ai-schedule-app/microsoft-oauth-client-??????'),
        ],
      },
    ]);
    // 本番は本番の名前だけ（dev のものや、DB・外部 API キーのシークレットには届かない）
    expect(secretStatements(prod)).toEqual([
      {
        actions: ['secretsmanager:GetSecretValue'],
        resources: [
          arn('ai-schedule-app/prod/google-oauth-client-??????'),
          arn('ai-schedule-app/prod/microsoft-oauth-client-??????'),
        ],
      },
    ]);
    // 利用者ごとのシークレットを作る・書く・消す権限は、どのロールにも無い
    for (const t of [dev, prod]) {
      const all = JSON.stringify(policies(t));
      expect(all).not.toMatch(/secretsmanager:(CreateSecret|PutSecretValue|DeleteSecret)/);
      expect(all).not.toContain('/integration/');
    }
  });

  it('カレンダー連携の鍵（KMS）は環境ごとに1つ。自動ローテーションは無効（費用を月 $1 に固定）', () => {
    for (const [t, stage, policy] of [
      [dev, 'dev', 'Delete'],
      [prod, 'prod', 'Retain'],
    ] as const) {
      t.resourceCountIs('AWS::KMS::Key', 1);
      // 対称鍵（既定）。消す環境でも、7日は取り消せる
      t.hasResource('AWS::KMS::Key', {
        Properties: { EnableKeyRotation: false, PendingWindowInDays: 7 },
        DeletionPolicy: policy,
        UpdateReplacePolicy: policy,
      });
      const key = Object.values(t.findResources('AWS::KMS::Key'))[0] as {
        Properties: { KeySpec?: string; KeyUsage?: string };
      };
      expect(key.Properties.KeySpec ?? 'SYMMETRIC_DEFAULT').toBe('SYMMETRIC_DEFAULT');
      expect(key.Properties.KeyUsage ?? 'ENCRYPT_DECRYPT').toBe('ENCRYPT_DECRYPT');
      t.resourceCountIs('AWS::KMS::Alias', 1);
      t.hasResourceProperties('AWS::KMS::Alias', {
        AliasName: `alias/ai-schedule-app/${stage}/integration-token`,
      });
    }
  });

  it('鍵を使えるのはサーバのタスクロールだけ：データキーをもらう・戻すの2つ、この鍵だけ、暗号化コンテキストの条件つき', () => {
    for (const t of [dev, prod]) {
      const [keyId] = Object.keys(t.findResources('AWS::KMS::Key'));
      const kms = taskRoleStatements(t).filter((s) => JSON.stringify(s.Action).includes('kms:'));
      expect(kms).toEqual([
        {
          Action: ['kms:Decrypt', 'kms:GenerateDataKey'],
          Effect: 'Allow',
          Resource: { 'Fn::GetAtt': [keyId, 'Arn'] },
          Condition: { StringEquals: { 'kms:EncryptionContext:purpose': 'calendar-token' } },
        },
      ]);
      // ほかのロール（実行ロール・バッチ・Scheduler）には、KMS の権限が無い
      const withKms = policies(t).filter((p) =>
        p.Properties.PolicyDocument.Statement.some((s) =>
          JSON.stringify(s.Action).includes('kms:'),
        ),
      );
      expect(withKms).toHaveLength(1);
      // 鍵のポリシーは、アカウントの IAM に委ねる既定のものだけ（特定のロール・外部のアカウントを足していない）
      const key = Object.values(t.findResources('AWS::KMS::Key'))[0] as {
        Properties: { KeyPolicy: { Statement: { Action: unknown; Principal: unknown }[] } };
      };
      expect(key.Properties.KeyPolicy.Statement).toHaveLength(1);
      expect(JSON.stringify(key.Properties.KeyPolicy.Statement[0]!.Principal)).toContain(':root');
    }
  });

  it('実行ロールは注入するシークレット（DB・外部 API キー3つ）だけを読める', () => {
    const own = new Set(taskRoleStatements(dev));
    const resources = policies(dev)
      .flatMap((p) => p.Properties.PolicyDocument.Statement)
      .filter((s) => !own.has(s))
      .filter((s) => JSON.stringify(s.Action).includes('secretsmanager:'))
      .flatMap((s) => s.Resource);
    expect(resources).toHaveLength(4);
    expect(JSON.stringify(resources)).toContain('google-maps-api-key_web');
    expect(JSON.stringify(resources)).not.toContain('"*"');
  });

  it('dev のサーバのロググループは30日保持で、作り直せるよう削除可能', () => {
    dev.hasResource('AWS::Logs::LogGroup', {
      Properties: { LogGroupName: '/schedule-app/dev/server', RetentionInDays: 30 },
      DeletionPolicy: 'Delete',
    });
  });

  it('サービスは公開 IP なし・失敗時は自動で戻す。ECS Exec は dev で有効、本番で無効', () => {
    dev.hasResourceProperties('AWS::ECS::Service', {
      DesiredCount: 1,
      LaunchType: 'FARGATE',
      EnableExecuteCommand: true,
      DeploymentConfiguration: Match.objectLike({
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
        MinimumHealthyPercent: 100,
      }),
      NetworkConfiguration: {
        AwsvpcConfiguration: Match.objectLike({ AssignPublicIp: 'DISABLED' }),
      },
    });
    prod.hasResourceProperties('AWS::ECS::Service', { EnableExecuteCommand: false });
  });

  it('台数は config の範囲で CPU 60% を目安に増減する', () => {
    prod.hasResourceProperties('AWS::ApplicationAutoScaling::ScalableTarget', {
      MinCapacity: 2,
      MaxCapacity: 4,
    });
    prod.hasResourceProperties('AWS::ApplicationAutoScaling::ScalingPolicy', {
      TargetTrackingScalingPolicyConfiguration: Match.objectLike({ TargetValue: 60 }),
    });
  });

  it('ALB はインターネット向け・HTTPS 443 のみ（TLS 1.2 以上）・アクセスログあり。本番は削除保護あり', () => {
    dev.resourceCountIs('AWS::ElasticLoadBalancingV2::Listener', 1);
    dev.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 443,
      Protocol: 'HTTPS',
      SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06',
      DefaultActions: [Match.objectLike({ Type: 'fixed-response' })],
    });
    const lb = Object.values(dev.findResources('AWS::ElasticLoadBalancingV2::LoadBalancer'))[0] as {
      Properties: { Scheme: string; LoadBalancerAttributes: { Key: string; Value: unknown }[] };
    };
    expect(lb.Properties.Scheme).toBe('internet-facing');
    expect(
      Object.fromEntries(lb.Properties.LoadBalancerAttributes.map((a) => [a.Key, a.Value])),
    ).toMatchObject({
      'access_logs.s3.enabled': 'true',
      'access_logs.s3.prefix': 'alb',
      'idle_timeout.timeout_seconds': '60',
      'routing.http.drop_invalid_header_fields.enabled': 'true',
    });
    prod.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      LoadBalancerAttributes: Match.arrayWith([
        { Key: 'deletion_protection.enabled', Value: 'true' },
      ]),
    });
  });

  it('/api/* と /agent/* を、CloudFront のヘッダーがあるときだけサーバへ振り分ける', () => {
    dev.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', {
      Priority: 10,
      Conditions: [
        { Field: 'path-pattern', PathPatternConfig: { Values: ['/api/*', '/agent/*'] } },
        {
          Field: 'http-header',
          HttpHeaderConfig: { HttpHeaderName: 'X-Origin-Verify', Values: [Match.anyValue()] },
        },
      ],
    });
    // ヘッダーの値はテンプレートに書かず、デプロイ時に Secrets Manager から読む
    const rule = JSON.stringify(dev.findResources('AWS::ElasticLoadBalancingV2::ListenerRule'));
    expect(rule).toContain('{{resolve:secretsmanager:');
    dev.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'ai-schedule-app/dev/origin-verify',
      GenerateSecretString: Match.objectLike({ PasswordLength: 32, ExcludePunctuation: true }),
    });
  });

  it('ヘルスチェックは /api/health', () => {
    dev.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      Port: 3000,
      Protocol: 'HTTP',
      TargetType: 'ip',
      HealthCheckPath: '/api/health',
      Matcher: { HttpCode: '200' },
    });
  });

  describe('削除バッチの定期実行', () => {
    const taskDefs = (t: Template) =>
      Object.values(t.findResources('AWS::ECS::TaskDefinition')) as {
        Properties: {
          Family: string;
          ContainerDefinitions: {
            Command?: string[];
            PortMappings?: unknown[];
            Environment: { Name: string }[];
            Secrets: { Name: string }[];
          }[];
        };
      }[];
    const family = (t: Template, name: string) =>
      taskDefs(t).find((td) => td.Properties.Family === name);

    it('既定（3環境とも無効）では、スケジュールもバッチのタスク定義も作らない', () => {
      for (const t of [dev, synth('stg'), prod]) {
        t.resourceCountIs('AWS::Scheduler::Schedule', 0);
        t.resourceCountIs('AWS::ECS::TaskDefinition', 1);
      }
    });

    it('有効にすると、毎日 03:00（日本時間）に、DB だけを使うバッチのタスクを動かす', () => {
      const config = { ...STAGES.dev, app: { ...STAGES.dev.app, cleanupSchedule: true } };
      const enabled = synth('dev', config);
      enabled.hasResourceProperties('AWS::Scheduler::Schedule', {
        Name: 'schedule-app-dev-cleanup',
        ScheduleExpression: 'cron(0 3 * * ? *)',
        ScheduleExpressionTimezone: 'Asia/Tokyo',
        State: 'ENABLED',
        Target: Match.objectLike({
          EcsParameters: Match.objectLike({
            LaunchType: 'FARGATE',
            NetworkConfiguration: {
              AwsvpcConfiguration: Match.objectLike({ AssignPublicIp: 'DISABLED' }),
            },
          }),
        }),
      });
      enabled.resourceCountIs('AWS::Scheduler::Schedule', 1);
      enabled.resourceCountIs('AWS::ECS::TaskDefinition', 2);

      const batch = family(enabled, 'schedule-app-dev-batch')!.Properties.ContainerDefinitions[0]!;
      expect(batch.Command).toEqual(['node', 'server/dist/batch/cleanup.js']);
      expect(batch.PortMappings).toBeUndefined();
      expect(batch.Secrets.map((s) => s.Name).sort()).toEqual([
        'DB_HOST',
        'DB_PASSWORD',
        'DB_USER',
      ]);
      expect(batch.Environment.map((e) => e.Name)).not.toContain('DB_MIGRATE_ON_START');

      // サーバのタスク定義は、無効のときと同じ
      expect(family(enabled, 'schedule-app-dev-server')).toEqual(
        family(dev, 'schedule-app-dev-server'),
      );
      // バッチのタスクには、Bedrock の権限を付けない（付くのはサーバのタスクロールだけ）
      const bedrock = policies(enabled).filter((p) =>
        p.Properties.PolicyDocument.Statement.some((s) =>
          [s.Action].flat().join().includes('bedrock'),
        ),
      );
      expect(bedrock).toHaveLength(1);
      // カレンダー連携の鍵（KMS）の権限も、サーバのタスクロールだけ（バッチには付けない）
      const tokens = policies(enabled).filter((p) =>
        p.Properties.PolicyDocument.Statement.some((s) =>
          [s.Action].flat().includes('kms:Decrypt'),
        ),
      );
      expect(tokens).toHaveLength(1);

      // Scheduler のロールが動かせるのは、バッチのタスク定義だけ
      const logicalId = (name: string) =>
        Object.entries(enabled.findResources('AWS::ECS::TaskDefinition')).find(
          ([, td]) => (td as { Properties: { Family: string } }).Properties.Family === name,
        )![0];
      const statements = policies(enabled).flatMap((p) => p.Properties.PolicyDocument.Statement);
      const having = (action: string) =>
        statements.filter((s) => [s.Action].flat().includes(action));
      const runTask = having('ecs:RunTask');
      expect(runTask).toHaveLength(1);
      expect(JSON.stringify(runTask[0]!.Resource)).toContain(logicalId('schedule-app-dev-batch'));
      expect(JSON.stringify(runTask[0]!.Resource)).not.toContain(
        logicalId('schedule-app-dev-server'),
      );
      // 渡せるロールは、バッチのタスクロール・実行ロールの2つだけ
      const passRole = having('iam:PassRole');
      expect(passRole).toHaveLength(1);
      const passed = [passRole[0]!.Resource].flat().map((r) => JSON.stringify(r));
      expect(passed).toHaveLength(2);
      for (const role of passed) expect(role).toContain('BatchTaskDef');
    });
  });

  it('SG とそのルールを App スタックで追加しない（Network の定義だけを使う）', () => {
    dev.resourceCountIs('AWS::EC2::SecurityGroupIngress', 0);
    dev.resourceCountIs('AWS::EC2::SecurityGroupEgress', 0);
    dev.resourceCountIs('AWS::EC2::SecurityGroup', 0);
  });

  it('origin.<appDomain> を ALB に向ける', () => {
    dev.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'origin.dev.super-ai-schedule-app.com.',
      Type: 'A',
    });
  });
});
