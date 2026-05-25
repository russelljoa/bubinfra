/**
 * config.ts
 * ------------------------------------------------------------------
 * Project-specific values. A future maintainer should only ever need
 * to edit THIS file (and run the manual steps in the README) to
 * deploy the system into a fresh AWS account.
 *
 * Everything else in lib/ is generic and should not need changing.
 * ------------------------------------------------------------------
 */

export interface ProjectConfig {
  /** A short identifier used to name and tag all resources. */
  projectName: string;

  /** AWS account ID and region to deploy into. Leave region as us-east-1
   *  unless you have a reason to change it (CloudFront + ACM are simplest there). */
  account?: string;          // optional: falls back to the CLI's default account
  region: string;

  /** The custom domain for the site, e.g. "bublockchain.org".
   *  Leave as undefined until the domain is registered (see README step 2). */
  domainName?: string;

  /** Email domain that grants automatic "verified" status on sign-up. */
  verifiedEmailDomain: string;

  /** GitHub repository that Amplify builds the frontend from.
   *  Format: "owner/repo", e.g. "bu-blockchain/website". */
  githubOwner: string;
  githubRepo: string;
  githubBranch: string;

  /** Name of the AWS Secrets Manager secret holding a GitHub personal
   *  access token. Created manually once -- see README step 4. */
  githubTokenSecretName: string;

  /** Monthly USD threshold for the billing alarm. */
  billingAlarmThresholdUsd: number;

  /** Email address that receives billing + sponsor-inquiry notifications. */
  notificationEmail: string;
}

export const config: ProjectConfig = {
  projectName: 'bublockchain',

  // account: '123456789012',   // <-- optional, uncomment and set if needed
  region: 'us-east-1',

  // domainName: 'bublockchain.org',   // <-- set after registering the domain

  verifiedEmailDomain: 'bu.edu',

  githubOwner: 'bu-blockchain',         // <-- change to your GitHub org
  githubRepo: 'website',                // <-- change to your repo name
  githubBranch: 'main',

  githubTokenSecretName: 'bublockchain/github-token',

  billingAlarmThresholdUsd: 50,

  notificationEmail: 'bub@bu.edu',   // <-- change to a real club inbox
};
