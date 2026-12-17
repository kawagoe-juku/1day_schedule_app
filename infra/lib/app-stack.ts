import { CfnOutput, Duration, Stack, TimeZone, type StackProps } from 'aws-cdk-lib';
import type { ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import type { IUserPool, IUserPoolClient } from 'aws-cdk-lib/aws-cognito';
import { SecurityGroup, SubnetType, type ISecurityGroup, type IVpc } from 'aws-cdk-lib/aws-ec2';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import {
  Cluster,
  ContainerImage,
  CpuArchitecture,
  FargateService,
  FargateTaskDefinition,
  LogDrivers,
  OperatingSystemFamily,
  Secret as EcsSecret,
} from 'aws-cdk-lib/aws-ecs';
import {
  ApplicationListener,
  ApplicationLoadBalancer,
  ApplicationProtocol,
  ApplicationTargetGroup,
  ListenerAction,
  ListenerCondition,
  SslPolicy,
  TargetType,
} from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Key } from 'aws-cdk-lib/aws-kms';
import { Schedule, ScheduleExpression } from 'aws-cdk-lib/aws-scheduler';
import { EcsRunFargateTask } from 'aws-cdk-lib/aws-scheduler-targets';
import { LogGroup } from 'aws-cdk-lib/aws-logs';
import { ARecord, RecordTarget } from 'aws-cdk-lib/aws-route53';
import { LoadBalancerTarget } from 'aws-cdk-lib/aws-route53-targets';
import type { IBucket } from 'aws-cdk-lib/aws-s3';
import { Secret, type ISecret } from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import { API_PATHS, REPO_ROOT, lookupZone, removalPolicyOf, toRetentionDays } from './common.js';
import { BEDROCK_DECIDE_MODEL_ID, BEDROCK_MODEL_ID, PROJECT, type StageConfig } from './config.js';
import { DATABASE_NAME } from './data-stack.js';
import { APP_PORT } from './network-stack.js';
import {
  EXTERNAL_SECRETS,
  oauthClientSecretName,
  originVerifySecretName,
  type ExternalSecret,
} from './secrets.js';

/** ALB のヘルスチェック先（DB に触れないエンドポイント） */
const HEALTH_CHECK_PATH = '/api/health';
/** CloudFront から ALB へ接続するときのドメイン名（ALB 用証明書の *.<appDomain> に含まれる） */
export const originDomain = (appDomain: string): string => `origin.${appDomain}`;
/** CloudFront だけが ALB への要求に付けるヘッダー（値は Secrets Manager で自動生成） */
export const ORIGIN_VERIFY_HEADER = 'X-Origin-Verify';
/**
 * カレンダー連携の鍵（KMS）の自動ローテーション（年1回）。
 * 費用を月 $1 に固定するため無効にしている（有効にすると、1年ごとに＋$1、最大 $3/月）。
 * true にするだけで有効になる（古い暗号文は、そのまま復号できる）
 */
const INTEGRATION_KEY_ROTATION = false;

export interface AppStackProps extends StackProps {
  readonly config: StageConfig;
  readonly vpc: IVpc;
  readonly albSecurityGroup: ISecurityGroup;
  readonly appSecurityGroup: ISecurityGroup;
  readonly certificate: ICertificate;
  readonly dbSecret: ISecret;
  readonly externalSecrets: Record<ExternalSecret, ISecret>;
  readonly userPool: IUserPool;
  readonly webClient: IUserPoolClient;
  readonly logsBucket: IBucket;
  /** テスト用。指定しない場合は server/Dockerfile からイメージをビルドする */
  readonly image?: ContainerImage;
  /** テスト用。指定しない場合は Route 53 からホストゾーンを検索する */
  readonly hostedZoneId?: string;
}

/**
 * ECR（CDK アセット）・ECS Fargate・ALB（要件定義書 4.1.1・4.2.1）。
 *
 * - サーバは単一のコンテナで /api/* と /agent/* を受ける。ALB は HTTPS 443 のみ・CloudFront 経由のみ。
 * - CloudFront 経由の確認は2段階：SG で CloudFront の IP 範囲に限定し、さらに Web スタックの CloudFront だけが付けるヘッダーを転送の条件にする。
 * - SG は Network のものを変更不可として読み込み、CDK が自動でルールを足さないようにする（重複・全開放の防止）。
 * - イメージは CDK が server/Dockerfile からビルドして ECR に置く。
 * - DB の接続情報と外部 API キーは Secrets Manager から環境変数として注入する（イメージや設定に値を含めない）。
 * - タスクの権限は Bedrock（Claude）の呼び出しと、ECS Exec 用の通信（ssmmessages。dev・stg のみ）だけ。
 */
export class AppStack extends Stack {
  readonly loadBalancer: ApplicationLoadBalancer;
  readonly service: FargateService;
  /** CloudFront → ALB のヘッダーの値（Web スタックが使う） */
  readonly originVerifySecret: Secret;

  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);
    const { stage, app, ops, appDomain, retainOnDelete } = props.config;
    const name = `${PROJECT}-${stage}`;

    // Network で定義済みのルールだけを使う（mutable: false で CDK による追加を防ぐ）
    const fixedSg = (sgId: string, sg: ISecurityGroup) =>
      SecurityGroup.fromSecurityGroupId(this, sgId, sg.securityGroupId, { mutable: false });
    const albSg = fixedSg('AlbSg', props.albSecurityGroup);
    const appSg = fixedSg('AppSg', props.appSecurityGroup);

    const cluster = new Cluster(this, 'Cluster', { clusterName: name, vpc: props.vpc });

    const runtimePlatform = {
      cpuArchitecture: CpuArchitecture.ARM64,
      operatingSystemFamily: OperatingSystemFamily.LINUX,
    };
    const taskDefinition = new FargateTaskDefinition(this, 'TaskDef', {
      family: `${name}-server`,
      cpu: app.cpu,
      memoryLimitMiB: app.memoryMiB,
      runtimePlatform,
    });

    const logGroup = new LogGroup(this, 'ServerLogs', {
      logGroupName: `/${PROJECT}/${stage}/server`,
      retention: toRetentionDays(ops.logRetentionDays),
      // dev は作り直しやすいよう削除する（初回作成の失敗でロググループだけが残るのを防ぐ）
      removalPolicy: removalPolicyOf(retainOnDelete),
    });

    const image =
      props.image ??
      ContainerImage.fromAsset(REPO_ROOT, {
        file: 'server/Dockerfile',
        platform: Platform.LINUX_ARM64,
      });

    const external = (secret: ExternalSecret) =>
      EcsSecret.fromSecretsManager(props.externalSecrets[secret], EXTERNAL_SECRETS[secret].key);

    // サーバと削除バッチで共通の設定
    const environment = {
      NODE_ENV: 'production',
      HOST: '0.0.0.0',
      PORT: String(APP_PORT),
      LOG_LEVEL: 'info',
      APP_STAGE: stage,
      COGNITO_USER_POOL_ID: props.userPool.userPoolId,
      COGNITO_WEB_CLIENT_ID: props.webClient.userPoolClientId,
      BEDROCK_MODEL_ID,
      // 判断（AI②）だけ別のモデル。読み取りは BEDROCK_MODEL_ID
      BEDROCK_DECIDE_MODEL_ID,
      // DB 名は秘密ではないので通常の環境変数で渡す（ホスト・ユーザー・パスワードはシークレットから。ポートは既定の 5432）
      DB_NAME: DATABASE_NAME,
    };
    // カレンダー連携（サーバだけが使う）。OAuth クライアントは名前だけを渡し、サーバが使うときに読む
    const googleOAuthSecret = oauthClientSecretName(stage, 'google');
    const microsoftOAuthSecret = oauthClientSecretName(stage, 'microsoft');
    // 利用者ごとのトークンは、この鍵で暗号化して DB に置く（鍵は KMS の外に出ない）。
    // 鍵を消すと保存済みのトークンは読めなくなる（利用者は再連携が要る）ので、残す環境では残す
    const integrationKey = new Key(this, 'IntegrationTokenKey', {
      alias: `alias/ai-schedule-app/${stage}/integration-token`,
      description: `Calendar integration token encryption (${stage})`,
      enableKeyRotation: INTEGRATION_KEY_ROTATION,
      removalPolicy: removalPolicyOf(retainOnDelete),
      pendingWindow: Duration.days(7),
    });
    const secretArn = (name: string) =>
      `arn:aws:secretsmanager:${this.region}:${this.account}:secret:${name}`;
    const dbSecrets = {
      DB_HOST: EcsSecret.fromSecretsManager(props.dbSecret, 'host'),
      DB_USER: EcsSecret.fromSecretsManager(props.dbSecret, 'username'),
      DB_PASSWORD: EcsSecret.fromSecretsManager(props.dbSecret, 'password'),
    };

    taskDefinition.addContainer('server', {
      containerName: 'server',
      image,
      portMappings: [{ containerPort: APP_PORT }],
      logging: LogDrivers.awsLogs({ logGroup, streamPrefix: 'server' }),
      environment: {
        ...environment,
        // 起動時に未適用のマイグレーションを適用してから受付を始める（失敗した版は起動せず、前の版に戻る）
        DB_MIGRATE_ON_START: 'true',
        PUBLIC_BASE_URL: `https://${appDomain}`,
        INTEGRATION_KMS_KEY_ID: integrationKey.keyArn,
        GOOGLE_OAUTH_SECRET_NAME: googleOAuthSecret,
        MS_OAUTH_SECRET_NAME: microsoftOAuthSecret,
      },
      secrets: {
        ...dbSecrets,
        GOOGLE_MAPS_SERVER_KEY: external('googleMapsServer'),
        GOOGLE_MAPS_BROWSER_KEY: external('googleMapsBrowser'),
        NAVITIME_RAPIDAPI_KEY: external('navitime'),
      },
    });

    // Bedrock：国内処理（jp.）の推論プロファイル経由で Claude だけを呼べる。
    // jp. の推論プロファイルは東京・大阪のどちらかで処理するため、モデルは両リージョンを許可する。
    taskDefinition.addToTaskRolePolicy(
      new PolicyStatement({
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [
          `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/jp.anthropic.*`,
          'arn:aws:bedrock:ap-northeast-1::foundation-model/anthropic.*',
          'arn:aws:bedrock:ap-northeast-3::foundation-model/anthropic.*',
        ],
      }),
    );

    // カレンダー連携：OAuth クライアント2つは読むだけ（末尾の6文字は Secrets Manager が付ける）
    taskDefinition.addToTaskRolePolicy(
      new PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [
          secretArn(`${googleOAuthSecret}-??????`),
          secretArn(`${microsoftOAuthSecret}-??????`),
        ],
      }),
    );
    // トークンの暗号化：この鍵で、データキーをもらう・戻すだけ（Encrypt・ReEncrypt・鍵の管理は付けない）。
    // サーバが付ける暗号化コンテキスト（固定値）のときだけ通す
    taskDefinition.addToTaskRolePolicy(
      new PolicyStatement({
        actions: ['kms:GenerateDataKey', 'kms:Decrypt'],
        resources: [integrationKey.keyArn],
        conditions: { StringEquals: { 'kms:EncryptionContext:purpose': 'calendar-token' } },
      }),
    );

    this.service = new FargateService(this, 'Service', {
      serviceName: `${name}-server`,
      cluster,
      taskDefinition,
      desiredCount: app.minTasks,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      vpcSubnets: { subnetType: SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [appSg],
      assignPublicIp: false,
      circuitBreaker: { rollback: true }, // 起動に失敗した版は自動で元に戻す
      enableExecuteCommand: app.ecsExec, // 調査用（使う IAM ユーザーには別途 ecs:ExecuteCommand の権限が要る）
      // 起動時のマイグレーション（Aurora の休止からの復帰を含む）が終わるまで、ヘルスチェックの失敗で止めない
      healthCheckGracePeriod: Duration.seconds(180),
    });
    this.service
      .autoScaleTaskCount({ minCapacity: app.minTasks, maxCapacity: app.maxTasks })
      .scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60 });

    if (app.cleanupSchedule) {
      // 削除バッチ：サーバと同じイメージを、毎日 03:00（日本時間）に単発のタスクとして動かす。
      // 使うのは DB だけ（外部 API キーと Bedrock の権限は付けない）。マイグレーションはサーバに任せる
      const batchTask = new FargateTaskDefinition(this, 'BatchTaskDef', {
        family: `${name}-batch`,
        cpu: 256,
        memoryLimitMiB: 512,
        runtimePlatform,
      });
      batchTask.addContainer('batch', {
        containerName: 'batch',
        image,
        command: ['node', 'server/dist/batch/cleanup.js'],
        logging: LogDrivers.awsLogs({ logGroup, streamPrefix: 'batch' }),
        environment,
        secrets: dbSecrets,
      });
      new Schedule(this, 'CleanupSchedule', {
        scheduleName: `${name}-cleanup`,
        description: 'Daily cleanup of expired memos and past calendar events',
        schedule: ScheduleExpression.cron({
          minute: '0',
          hour: '3',
          timeZone: TimeZone.ASIA_TOKYO,
        }),
        target: new EcsRunFargateTask(cluster, {
          taskDefinition: batchTask,
          vpcSubnets: { subnetType: SubnetType.PRIVATE_WITH_EGRESS },
          securityGroups: [appSg],
          assignPublicIp: false,
        }),
      });
    }

    this.loadBalancer = new ApplicationLoadBalancer(this, 'Alb', {
      loadBalancerName: name,
      vpc: props.vpc,
      internetFacing: true, // CloudFront からの接続用。SG で CloudFront 以外を拒否する
      vpcSubnets: { subnetType: SubnetType.PUBLIC },
      securityGroup: albSg,
      idleTimeout: Duration.seconds(60), // 計画生成のサーバ打ち切り（13秒）より長くする
      dropInvalidHeaderFields: true,
      deletionProtection: retainOnDelete,
    });
    this.loadBalancer.logAccessLogs(props.logsBucket, 'alb');

    const targetGroup = new ApplicationTargetGroup(this, 'ServerTargets', {
      targetGroupName: `${name}-server`,
      vpc: props.vpc,
      port: APP_PORT,
      protocol: ApplicationProtocol.HTTP,
      targetType: TargetType.IP,
      targets: [this.service],
      deregistrationDelay: Duration.seconds(30),
      healthCheck: {
        path: HEALTH_CHECK_PATH,
        healthyHttpCodes: '200',
        interval: Duration.seconds(30),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });

    const listener = new ApplicationListener(this, 'Https', {
      loadBalancer: this.loadBalancer,
      port: 443,
      protocol: ApplicationProtocol.HTTPS,
      certificates: [props.certificate],
      sslPolicy: SslPolicy.RECOMMENDED_TLS, // TLS 1.2 以上
      open: false, // 0.0.0.0/0 の許可を自動で足さない（CloudFront のみ許可は Network の SG で行う）
      defaultAction: ListenerAction.fixedResponse(404, {
        contentType: 'application/json',
        messageBody: JSON.stringify({
          // ALB の固定応答は ASCII にしておく（サーバを通らない応答。画面には出さない）
          error: { code: 'NOT_FOUND', message: 'Not found' },
        }),
      }),
    });
    // CloudFront の IP 範囲は他人の CloudFront とも共通なので、自分の CloudFront だけが付けるヘッダーも確かめる
    this.originVerifySecret = new Secret(this, 'OriginVerifySecret', {
      secretName: originVerifySecretName(stage),
      description: 'X-Origin-Verify header value (CloudFront to ALB)',
      generateSecretString: { passwordLength: 32, excludePunctuation: true },
    });
    listener.addAction('ApiAndAgent', {
      priority: 10,
      conditions: [
        ListenerCondition.pathPatterns([...API_PATHS]),
        ListenerCondition.httpHeader(ORIGIN_VERIFY_HEADER, [
          this.originVerifySecret.secretValue.unsafeUnwrap(), // デプロイ時に読み込む（テンプレートに値を書かない）
        ]),
      ],
      action: ListenerAction.forward([targetGroup]),
    });

    const originDomainName = originDomain(appDomain);
    new ARecord(this, 'OriginRecord', {
      zone: lookupZone(this, props.hostedZoneId),
      recordName: originDomainName,
      target: RecordTarget.fromAlias(new LoadBalancerTarget(this.loadBalancer)),
    });

    new CfnOutput(this, 'OriginDomain', { value: originDomainName });
  }
}
