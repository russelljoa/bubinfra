/**
 * lib/compute-stack.ts
 * ------------------------------------------------------------------
 * COMPUTE STACK -- stateless resources, safe to redeploy at any time.
 *
 * Contains:
 *   - Lambda  : a single Node.js function running the Fastify backend
 *   - API GW  : HTTP API with a Cognito JWT authorizer
 *   - CloudFront : CDN in front of the S3 image bucket
 *   - Amplify : hosts the Next.js frontend from GitHub
 *   - Billing alarm : warns the e-board if spend exceeds a threshold
 *
 * Nothing here holds member data, so `cdk destroy BuBlockchain-Compute`
 * is always safe -- the stateful stack is untouched.
 * ------------------------------------------------------------------
 */
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2_integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as apigwv2_authorizers from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as amplify from 'aws-cdk-lib/aws-amplify';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sns_subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as cw_actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as path from 'path';
import { ProjectConfig } from '../config';

interface ComputeStackProps extends cdk.StackProps {
  config: ProjectConfig;
  vpc: ec2.Vpc;
  database: rds.DatabaseInstance;
  dbSecret: secretsmanager.ISecret;
  dbSecurityGroup: ec2.SecurityGroup;
  userPool: cognito.UserPool;
  userPoolClient: cognito.UserPoolClient;
  rateLimitTable: dynamodb.Table;
  assetsBucket: s3.Bucket;
  assetsCdn: cloudfront.Distribution;
}

export class ComputeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ComputeStackProps) {
    super(scope, id, props);
    const {
      config, vpc, database, dbSecret, dbSecurityGroup,
      userPool, userPoolClient, rateLimitTable, assetsBucket, assetsCdn,
    } = props;

    // ============================================================
    // 1. Backend Lambda -- single Fastify function
    // ------------------------------------------------------------
    // One function runs the whole API behind a catch-all route.
    // It sits in the VPC's private subnets so it can reach RDS
    // directly and still reach the internet (SES, GitHub) via NAT.
    // ============================================================
    const apiLambdaSg = new ec2.SecurityGroup(this, 'ApiLambdaSg', {
      vpc,
      description: 'Security group for the backend API Lambda.',
      allowAllOutbound: true,
    });

    // Allow the Lambda's security group to reach Postgres (port 5432).
    // NOTE: this is created as a standalone ingress-rule construct in
    // THIS (compute) stack. Calling dbSecurityGroup.addIngressRule()
    // directly would mutate a resource owned by the stateful stack and
    // create a cyclic stack dependency. A CfnSecurityGroupIngress here
    // references both SGs by ID without that cycle.
    new ec2.CfnSecurityGroupIngress(this, 'DbIngressFromApiLambda', {
      groupId: dbSecurityGroup.securityGroupId,
      sourceSecurityGroupId: apiLambdaSg.securityGroupId,
      ipProtocol: 'tcp',
      fromPort: 5432,
      toPort: 5432,
      description: 'Allow the API Lambda to connect to PostgreSQL.',
    });

    const apiFunction = new lambda.Function(this, 'ApiFunction', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      // NOTE: run `npm install` inside lambda/api before `cdk deploy`
      // so node_modules (fastify, etc.) ships with the function.
      code: lambda.Code.fromAsset(path.join(__dirname, '..', 'lambda', 'api')),
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [apiLambdaSg],
      environment: {
        DB_SECRET_ARN: dbSecret.secretArn,
        DB_NAME: 'bublockchain',
        RATE_LIMIT_TABLE: rateLimitTable.tableName,
        ASSETS_BUCKET: assetsBucket.bucketName,
        USER_POOL_ID: userPool.userPoolId,
        USER_POOL_CLIENT_ID: userPoolClient.userPoolClientId,
        VERIFIED_EMAIL_DOMAIN: config.verifiedEmailDomain,
        NOTIFICATION_EMAIL: config.notificationEmail,
      },
      description: 'BU Blockchain backend API (Fastify on Lambda).',
    });

    // -- grant the function the permissions it needs --
    dbSecret.grantRead(apiFunction);                 // read DB credentials
    rateLimitTable.grantReadWriteData(apiFunction);  // sliding-window counters
    assetsBucket.grantReadWrite(apiFunction);        // presigned URL generation
    // SES send permission (mailing list, OTP, sponsor notifications).
    apiFunction.addToRolePolicy(new cdk.aws_iam.PolicyStatement({
      actions: ['ses:SendEmail', 'ses:SendRawEmail'],
      resources: ['*'],
    }));
    // Allow the backend to manage Cognito group membership (role grants).
    apiFunction.addToRolePolicy(new cdk.aws_iam.PolicyStatement({
      actions: [
        'cognito-idp:AdminAddUserToGroup',
        'cognito-idp:AdminRemoveUserFromGroup',
        'cognito-idp:AdminUpdateUserAttributes',
        'cognito-idp:AdminGetUser',
      ],
      resources: [userPool.userPoolArn],
    }));

    // ============================================================
    // 2. API Gateway -- HTTP API with Cognito JWT authorizer
    // ------------------------------------------------------------
    // The JWT authorizer rejects unauthenticated requests before
    // they reach the Lambda. Public routes (e.g. GET /posts) can be
    // declared without the authorizer inside the backend code, or a
    // second unauthenticated route can be added here later.
    // ============================================================
    const jwtAuthorizer = new apigwv2_authorizers.HttpJwtAuthorizer(
      'JwtAuthorizer',
      `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`,
      {
        jwtAudience: [userPoolClient.userPoolClientId],
      },
    );

    const httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      apiName: `${config.projectName}-api`,
      description: 'BU Blockchain public API.',
      corsPreflight: {
        allowOrigins: ['*'],            // tighten to your domain in production
        allowMethods: [apigwv2.CorsHttpMethod.ANY],
        allowHeaders: ['authorization', 'content-type'],
      },
    });

    const lambdaIntegration = new apigwv2_integrations.HttpLambdaIntegration(
      'LambdaIntegration', apiFunction,
    );

    // Authenticated catch-all: everything under /api/* requires a valid JWT.
    httpApi.addRoutes({
      path: '/api/{proxy+}',
      methods: [apigwv2.HttpMethod.ANY],
      integration: lambdaIntegration,
      authorizer: jwtAuthorizer,
    });

    // Public catch-all: open routes (blog reads, repo cards, etc.).
    // The backend still enforces rate limiting on these.
    httpApi.addRoutes({
      path: '/public/{proxy+}',
      methods: [apigwv2.HttpMethod.ANY],
      integration: lambdaIntegration,
    });

    // ============================================================
    // 3. Amplify -- hosts the Next.js frontend from GitHub
    // ------------------------------------------------------------
    // Reads a GitHub personal access token from Secrets Manager.
    // That secret is created MANUALLY once -- see README step 4.
    // Frontend env vars below are injected at build time.
    //
    // NOTE: the CloudFront image CDN lives in the STATEFUL stack
    // (co-located with its S3 bucket to avoid a cyclic dependency);
    // its domain is passed in here as `assetsCdn`.
    // ============================================================
    const githubToken = secretsmanager.Secret.fromSecretNameV2(
      this, 'GithubToken', config.githubTokenSecretName,
    );

    const amplifyApp = new amplify.CfnApp(this, 'AmplifyApp', {
      name: `${config.projectName}-website`,
      repository: `https://github.com/${config.githubOwner}/${config.githubRepo}`,
      accessToken: githubToken.secretValue.unsafeUnwrap(),
      platform: 'WEB_COMPUTE',          // required for Next.js SSR
      environmentVariables: [
        { name: 'NEXT_PUBLIC_API_URL', value: httpApi.apiEndpoint },
        { name: 'NEXT_PUBLIC_USER_POOL_ID', value: userPool.userPoolId },
        { name: 'NEXT_PUBLIC_USER_POOL_CLIENT_ID', value: userPoolClient.userPoolClientId },
        { name: 'NEXT_PUBLIC_ASSETS_CDN', value: `https://${assetsCdn.distributionDomainName}` },
        { name: 'AWS_REGION', value: this.region },
      ],
      buildSpec: [
        'version: 1',
        'frontend:',
        '  phases:',
        '    preBuild:',
        '      commands:',
        '        - npm ci',
        '    build:',
        '      commands:',
        '        - npm run build',
        '  artifacts:',
        '    baseDirectory: .next',
        '    files:',
        '      - "**/*"',
        '  cache:',
        '    paths:',
        '      - node_modules/**/*',
      ].join('\n'),
    });

    const amplifyBranch = new amplify.CfnBranch(this, 'AmplifyBranch', {
      appId: amplifyApp.attrAppId,
      branchName: config.githubBranch,
      enableAutoBuild: true,
      stage: 'PRODUCTION',
    });

    // ============================================================
    // 4. Billing alarm (plan Sec 10 + 11)
    // ------------------------------------------------------------
    // Warns the e-board by email if estimated monthly charges exceed
    // the configured threshold. NOTE: the EstimatedCharges metric is
    // only published in us-east-1 -- this stack must deploy there
    // (or the alarm should be moved to a us-east-1 stack).
    // ============================================================
    const billingTopic = new sns.Topic(this, 'BillingAlarmTopic', {
      displayName: 'BU Blockchain billing alerts',
    });
    billingTopic.addSubscription(
      new sns_subscriptions.EmailSubscription(config.notificationEmail),
    );

    const billingAlarm = new cloudwatch.Alarm(this, 'BillingAlarm', {
      alarmDescription: `Estimated AWS charges exceeded $${config.billingAlarmThresholdUsd}.`,
      metric: new cloudwatch.Metric({
        namespace: 'AWS/Billing',
        metricName: 'EstimatedCharges',
        dimensionsMap: { Currency: 'USD' },
        statistic: 'Maximum',
        period: cdk.Duration.hours(6),
      }),
      threshold: config.billingAlarmThresholdUsd,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    billingAlarm.addAlarmAction(new cw_actions.SnsAction(billingTopic));

    // ============================================================
    // Outputs
    // ============================================================
    new cdk.CfnOutput(this, 'ApiEndpoint', {
      value: httpApi.apiEndpoint,
      description: 'Base URL of the backend HTTP API.',
    });
    new cdk.CfnOutput(this, 'AssetsCdnDomain', {
      value: `https://${assetsCdn.distributionDomainName}`,
      description: 'CloudFront domain serving S3 image assets (defined in the stateful stack).',
    });
    new cdk.CfnOutput(this, 'AmplifyAppId', {
      value: amplifyApp.attrAppId,
      description: 'Amplify app ID (find the live URL in the Amplify console).',
    });
    new cdk.CfnOutput(this, 'AmplifyDefaultDomain', {
      value: `https://${config.githubBranch}.${amplifyApp.attrDefaultDomain}`,
      description: 'Default Amplify URL for the deployed frontend branch.',
    });
  }
}
