#!/usr/bin/env node
/**
 * bin/app.ts
 * ------------------------------------------------------------------
 * CDK application entry point.
 *
 * Two stacks, deliberately separated (see the architecture plan, Sec 8.1):
 *
 *   1. StatefulStack  -- VPC, RDS, Cognito, DynamoDB, S3.
 *      Holds member data. Resources use RETAIN removal policy so a
 *      botched deploy can never destroy them.
 *
 *   2. ComputeStack   -- Lambda, API Gateway, CloudFront, Amplify.
 *      Stateless. Safe to tear down and redeploy at any time.
 *
 * The compute stack depends on the stateful stack and consumes its
 * outputs (db endpoint, user pool id, table name, bucket name).
 * ------------------------------------------------------------------
 */
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { config } from '../config';
import { StatefulStack } from '../lib/stateful-stack';
import { ComputeStack } from '../lib/compute-stack';

const app = new cdk.App();

const env: cdk.Environment = {
  account: config.account ?? process.env.CDK_DEFAULT_ACCOUNT,
  region: config.region ?? process.env.CDK_DEFAULT_REGION,
};

// ---- Stack 1: stateful resources (member data lives here) ----
const stateful = new StatefulStack(app, 'BuBlockchain-Stateful', {
  env,
  description: 'BU Blockchain Club -- stateful resources (RDS, Cognito, DynamoDB, S3).',
  config,
});

// ---- Stack 2: compute resources (stateless, safe to redeploy) ----
const compute = new ComputeStack(app, 'BuBlockchain-Compute', {
  env,
  description: 'BU Blockchain Club -- compute resources (Lambda, API Gateway, CloudFront, Amplify).',
  config,
  // wire the outputs of the stateful stack into the compute stack
  vpc: stateful.vpc,
  database: stateful.database,
  dbSecret: stateful.dbSecret,
  dbSecurityGroup: stateful.dbSecurityGroup,
  userPool: stateful.userPool,
  userPoolClient: stateful.userPoolClient,
  rateLimitTable: stateful.rateLimitTable,
  assetsBucket: stateful.assetsBucket,
  assetsCdn: stateful.assetsCdn,
});

compute.addDependency(stateful);

// ---- Tag everything for easy billing identification (plan Sec 11) ----
cdk.Tags.of(app).add('project', config.projectName);
