# BU Blockchain Club — Cloud Infrastructure (AWS CDK)

This repository defines the **entire cloud backend** for the BU Blockchain Club
website as infrastructure-as-code, using the **AWS CDK (TypeScript)**.

A successor with moderate technical skill should be able to deploy the whole
system into a fresh AWS account by following this README. That is the point of
the project — see the architecture plan for the full reasoning.

---

## What this deploys

Two CDK stacks (kept separate so application redeploys can never destroy data):

| Stack | Contains | Safe to destroy? |
|-------|----------|------------------|
| `BuBlockchain-Stateful` | VPC, RDS PostgreSQL, Cognito, DynamoDB, S3 | **No** — holds member data (RETAIN policy) |
| `BuBlockchain-Compute`  | Lambda, API Gateway, CloudFront, Amplify, billing alarm | Yes — stateless |

The backend Lambda is a single **Fastify** app. It is delivered here as a
**working skeleton**: the infrastructure is fully real and deployable, and the
API answers with placeholder JSON until you implement the route handlers
(every file in `lambda/api/routes/` has `TODO(phase N)` markers).

---

## Repository layout

```
bu-blockchain-infra/
├── bin/app.ts              CDK entry point — wires the two stacks together
├── config.ts               ALL project-specific values live here — edit this
├── lib/
│   ├── stateful-stack.ts    VPC, RDS, Cognito, DynamoDB, S3
│   └── compute-stack.ts     Lambda, API Gateway, CloudFront, Amplify, alarm
├── lambda/
│   ├── triggers/
│   │   └── auto-verify.js   Cognito post-confirmation trigger (bu.edu verify)
│   └── api/                 the backend Fastify app
│       ├── index.js          Lambda handler wrapper
│       ├── app.js            Fastify app + global rate-limit hook
│       ├── rate-limit.js     sliding-window limiter (DynamoDB)
│       └── routes/           public / auth / blog / admin  (stubbed)
├── schema.sql              PostgreSQL schema — run once after first deploy
└── README.md
```

---

## One-time setup

You need these installed locally: **Node.js 20+**, the **AWS CLI**, and Git.

### Step 1 — AWS account & credentials

Use the **dedicated club AWS account** (not a personal one). Create an IAM user
with admin access, then:

```bash
aws configure          # paste the access key, secret, and region (us-east-1)
```

### Step 2 — Register the domain (optional at first)

Register the domain (e.g. `bublockchain.org`) and store the registrar login in
the club's shared password manager. Once registered, set `domainName` in
`config.ts`. You can deploy without a domain and add it later.

### Step 3 — Request SES production access

New SES accounts are sandboxed (can only email verified addresses). In the SES
console, **verify your sending domain** and **request production access**. This
is a manual AWS approval and is not expressible in code.

### Step 4 — Create the GitHub token secret

Amplify needs a GitHub personal access token to pull the frontend repo. Create
a classic PAT with `repo` scope, then store it in Secrets Manager:

```bash
aws secretsmanager create-secret \
  --name bublockchain/github-token \
  --secret-string "ghp_your_token_here"
```

(The secret name must match `githubTokenSecretName` in `config.ts`.)

### Step 5 — Edit `config.ts`

Open `config.ts` and set: `githubOwner`, `githubRepo`, `notificationEmail`, and
(once registered) `domainName`. Everything else has sensible defaults.

---

## Deploying

```bash
# 1. install CDK project dependencies
npm install

# 2. install the backend Lambda's dependencies (fastify, etc.)
#    -- this MUST be done so node_modules ships with the function
cd lambda/api && npm install && cd ../..

# 3. one-time per account/region: give CDK a place to store assets
npx cdk bootstrap

# 4. deploy both stacks
npx cdk deploy --all
```

The first deploy takes roughly **15–25 minutes** (RDS and CloudFront are slow to
create). CDK prints the stack **outputs** at the end — note the API endpoint,
User Pool ID, and Amplify URL.

> **Tip:** `npx cdk diff` shows what a deploy *would* change before you run it.

---

## Initialize the database

After the first deploy, create the tables. The RDS instance lives in private
subnets, so connect through a bastion, an SSM port-forward session, or by
temporarily running the command from inside the VPC. Retrieve the credentials:

```bash
aws secretsmanager get-secret-value \
  --secret-id <DatabaseSecretArn-from-stack-output> \
  --query SecretString --output text
```

Then apply the schema:

```bash
psql "host=<DatabaseEndpoint> dbname=bublockchain user=dbadmin password=<pw>" \
  -f schema.sql
```

---

## Connecting the frontend

The Next.js frontend lives in a **separate repository** (the one named in
`config.ts`). Amplify auto-builds it on every push to the configured branch.
The CDK injects these build-time environment variables automatically:

- `NEXT_PUBLIC_API_URL` — the backend API base URL
- `NEXT_PUBLIC_USER_POOL_ID` / `NEXT_PUBLIC_USER_POOL_CLIENT_ID` — Cognito
- `NEXT_PUBLIC_ASSETS_CDN` — CloudFront image URL

The frontend uses these with AWS Amplify Auth (or `amazon-cognito-identity-js`)
to handle sign-in, sign-up, email OTP, and password reset directly against
Cognito.

---

## Building out the backend

The route handlers are stubbed. Implement them following the build order in
Section 9 of the architecture plan. Each `routes/*.js` file has `TODO(phase N)`
comments pointing to what to write. The sliding-window rate limiter
(`rate-limit.js`) and the `bu.edu` auto-verify trigger are already complete.

Suggested order: phase 2 auth → phase 3 blog/tags/dashboard → phase 4 public
sections → phase 5 alumni → phase 6 mailing list & sponsor form → phase 7 is
already done (rate limiting is wired globally in `app.js`).

---

## Routine operations

| Task | Command |
|------|---------|
| See pending changes | `npx cdk diff` |
| Deploy a change | `npx cdk deploy --all` |
| Redeploy only the backend | `npx cdk deploy BuBlockchain-Compute` |
| Tear down compute (safe) | `npx cdk destroy BuBlockchain-Compute` |

**Never** run `cdk destroy` on the stateful stack. Its resources use a `RETAIN`
removal policy and the database has deletion protection, so even an accidental
attempt will not delete member data — but do not rely on that as a habit.

---

## Cost

Roughly **$15–25/month** after the first year. The RDS instance is AWS
free-tier eligible for the first 12 months, after which the bill steps up by
~$13/month — the e-board should know this in advance. A billing alarm emails
`notificationEmail` if monthly spend exceeds the threshold in `config.ts`.

---

## Handoff checklist (do this at every leadership transition)

- [ ] AWS account, domain registrar, and GitHub org are owned by the **club**,
      never an individual.
- [ ] All shared credentials are in the club password manager and up to date.
- [ ] RDS automated backups and deletion protection are still enabled.
- [ ] The new maintainer has read the architecture plan and this README.
- [ ] Resist adding new services or integrations — every addition is one more
      thing that can break after its author graduates.
