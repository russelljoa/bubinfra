/**
 * lib/stateful-stack.ts
 * ------------------------------------------------------------------
 * STATEFUL STACK -- everything here holds data we cannot afford to lose.
 *
 * Design rules (architecture plan, Sec 8.1):
 *   - Every data-bearing resource uses RemovalPolicy.RETAIN, so that
 *     `cdk destroy` or a failed deploy leaves the data intact.
 *   - The database additionally has deletion protection enabled.
 *   - Automated backups are on, with a 14-day retention window.
 *
 * If you ever genuinely need to delete these resources, you must do it
 * by hand in the AWS console -- that friction is intentional.
 * ------------------------------------------------------------------
 */
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as cloudfront_origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as path from 'path';
import { ProjectConfig } from '../config';

interface StatefulStackProps extends cdk.StackProps {
  config: ProjectConfig;
}

export class StatefulStack extends cdk.Stack {
  // Outputs consumed by the compute stack:
  public readonly vpc: ec2.Vpc;
  public readonly database: rds.DatabaseInstance;
  public readonly dbSecret: secretsmanager.ISecret;
  public readonly dbSecurityGroup: ec2.SecurityGroup;
  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly rateLimitTable: dynamodb.Table;
  public readonly assetsBucket: s3.Bucket;
  public readonly assetsCdn: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: StatefulStackProps) {
    super(scope, id, props);
    const { config } = props;

    // ============================================================
    // 1. VPC
    // ------------------------------------------------------------
    // A small VPC for the database. We use 1 NAT gateway (not one
    // per AZ) to keep cost down -- a NAT gateway is ~$32/mo, so one
    // is the cheapest option that still lets Lambda reach the
    // internet (for SES, GitHub API, etc.) from private subnets.
    // ============================================================
    this.vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
        { name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    // ============================================================
    // 2. RDS for PostgreSQL  (db.t4g.micro, single-AZ)
    // ------------------------------------------------------------
    // Provisioned (not Aurora Serverless) -- see plan Sec 3.3.
    // Lives in isolated subnets; only the Lambda security group may
    // reach it. Direct VPC connection from Lambda (no RDS Proxy) is
    // the cheapest option at this traffic level.
    // ============================================================
    this.dbSecurityGroup = new ec2.SecurityGroup(this, 'DbSecurityGroup', {
      vpc: this.vpc,
      description: 'Security group for the RDS PostgreSQL instance.',
      allowAllOutbound: false,
    });

    this.database = new rds.DatabaseInstance(this, 'Database', {
      engine: rds.DatabaseInstanceEngine.postgres({
        version: rds.PostgresEngineVersion.VER_16,
      }),
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.BURSTABLE4_GRAVITON,
        ec2.InstanceSize.MICRO,
      ),
      vpc: this.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [this.dbSecurityGroup],
      multiAz: false,                                    // single-AZ: cost
      allocatedStorage: 20,
      maxAllocatedStorage: 100,                          // storage autoscaling
      databaseName: 'bublockchain',
      credentials: rds.Credentials.fromGeneratedSecret('dbadmin'),
      // ---- the longevity-critical settings ----
      backupRetention: cdk.Duration.days(14),            // automated backups
      deletionProtection: true,                          // can't delete by accident
      removalPolicy: cdk.RemovalPolicy.RETAIN,           // survives `cdk destroy`
      storageEncrypted: true,
      enablePerformanceInsights: false,                  // costs extra; not needed
    });

    // The auto-generated secret holding the DB master credentials.
    this.dbSecret = this.database.secret!;

    // ============================================================
    // 3. Cognito User Pool
    // ------------------------------------------------------------
    // Email + password, email OTP, password reset, verification.
    // Five role groups. A post-confirmation Lambda trigger grants
    // "verified" status to anyone who signs up with a bu.edu email.
    // ============================================================

    // -- the post-confirmation trigger Lambda (auto-verify bu.edu) --
    const autoVerifyTrigger = new lambda.Function(this, 'AutoVerifyTrigger', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'auto-verify.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', 'lambda', 'triggers')),
      timeout: cdk.Duration.seconds(10),
      environment: {
        VERIFIED_EMAIL_DOMAIN: config.verifiedEmailDomain,
      },
      description: 'Cognito post-confirmation trigger: auto-verifies bu.edu sign-ups.',
    });

    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: `${config.projectName}-users`,
      selfSignUpEnabled: true,                           // anyone may register
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: {
        email: { required: true, mutable: true },
        fullname: { required: false, mutable: true },
      },
      // "verified" status is mirrored here as a custom attribute so the
      // frontend can read it from the JWT. The DB users table remains
      // the source of truth (plan Sec 6.3).
      customAttributes: {
        verified: new cognito.BooleanAttribute({ mutable: true }),
      },
      passwordPolicy: {
        minLength: 10,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      lambdaTriggers: {
        postConfirmation: autoVerifyTrigger,
      },
      // Member data: keep the pool even if the stack is torn down.
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // -- the five role groups (plan Sec 6.1) --
    // Precedence: lower number = higher priority when surfaced in tokens.
    const roleGroups: { name: string; precedence: number; description: string }[] = [
      { name: 'admin',     precedence: 1, description: 'Full control; grants all roles.' },
      { name: 'builder',   precedence: 2, description: 'Manages Builders section; grants Publisher.' },
      { name: 'outreach',  precedence: 3, description: 'Manages Outreach; grants Publisher.' },
      { name: 'publisher', precedence: 4, description: 'Creates and publishes blog posts.' },
      { name: 'member',    precedence: 5, description: 'Default role for any registered user.' },
    ];
    for (const g of roleGroups) {
      new cognito.CfnUserPoolGroup(this, `Group-${g.name}`, {
        userPoolId: this.userPool.userPoolId,
        groupName: g.name,
        precedence: g.precedence,
        description: g.description,
      });
    }

    // -- app client used by the Next.js frontend --
    this.userPoolClient = this.userPool.addClient('WebClient', {
      userPoolClientName: `${config.projectName}-web`,
      authFlows: {
        userSrp: true,            // email + password
        userPassword: true,       // needed for some flows
      },
      preventUserExistenceErrors: true,
      accessTokenValidity: cdk.Duration.hours(1),
      idTokenValidity: cdk.Duration.hours(1),
      refreshTokenValidity: cdk.Duration.days(30),
    });

    // ============================================================
    // 4. DynamoDB -- sliding-window rate limiting (plan Sec 3.5)
    // ------------------------------------------------------------
    // One row per request: PK = client identity, SK = timestamp.
    // TTL auto-expires old rows so the table never needs cleanup.
    // Pay-per-request: no capacity to manage, ~$0 at this scale.
    // ============================================================
    this.rateLimitTable = new dynamodb.Table(this, 'RateLimitTable', {
      tableName: `${config.projectName}-rate-limit`,
      partitionKey: { name: 'clientId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'requestId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',                  // auto-cleanup
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // ============================================================
    // 5. S3 -- image assets (plan Sec 3.6)
    // ------------------------------------------------------------
    // Blog images, repo cards, social thumbnails. Browser uploads
    // directly via presigned URLs. Private bucket; CloudFront (in
    // the compute stack) is granted read access via OAC.
    // ============================================================
    this.assetsBucket = new s3.Bucket(this, 'AssetsBucket', {
      bucketName: `${config.projectName}-assets-${this.account}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      versioned: true,                                   // protects against overwrite
      cors: [
        {
          // allows browser presigned-URL uploads
          allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET],
          allowedOrigins: ['*'],                         // tighten to your domain in prod
          allowedHeaders: ['*'],
          maxAge: 3000,
        },
      ],
      lifecycleRules: [
        { abortIncompleteMultipartUploadAfter: cdk.Duration.days(7) },
      ],
    });

    // ------------------------------------------------------------
    // CloudFront CDN in front of the image bucket (plan Sec 3.6).
    //
    // Co-located with the bucket in this stack on purpose: CloudFront
    // with Origin Access Control writes a bucket policy referencing
    // the distribution. If the distribution lived in the compute
    // stack, that policy write would make the stateful stack depend
    // on the compute stack -- a cyclic reference. Keeping both here
    // avoids that. CloudFront is stateless, so this is safe.
    // ------------------------------------------------------------
    this.assetsCdn = new cloudfront.Distribution(this, 'AssetsCdn', {
      defaultBehavior: {
        origin: cloudfront_origins.S3BucketOrigin.withOriginAccessControl(this.assetsBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      },
      comment: 'BU Blockchain image asset CDN.',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,   // cheapest: NA + EU edges
    });

    // ============================================================
    // Outputs -- handy values printed after deploy
    // ============================================================
    new cdk.CfnOutput(this, 'DatabaseEndpoint', {
      value: this.database.dbInstanceEndpointAddress,
      description: 'RDS PostgreSQL endpoint hostname.',
    });
    new cdk.CfnOutput(this, 'DatabaseSecretArn', {
      value: this.dbSecret.secretArn,
      description: 'Secrets Manager ARN holding the DB credentials.',
    });
    new cdk.CfnOutput(this, 'UserPoolId', {
      value: this.userPool.userPoolId,
      description: 'Cognito User Pool ID (set as NEXT_PUBLIC_USER_POOL_ID).',
    });
    new cdk.CfnOutput(this, 'UserPoolClientId', {
      value: this.userPoolClient.userPoolClientId,
      description: 'Cognito app client ID (set as NEXT_PUBLIC_USER_POOL_CLIENT_ID).',
    });
    new cdk.CfnOutput(this, 'RateLimitTableName', {
      value: this.rateLimitTable.tableName,
    });
    new cdk.CfnOutput(this, 'AssetsBucketName', {
      value: this.assetsBucket.bucketName,
    });
    new cdk.CfnOutput(this, 'AssetsCdnDomain', {
      value: `https://${this.assetsCdn.distributionDomainName}`,
      description: 'CloudFront domain serving S3 image assets.',
    });
  }
}
