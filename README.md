# postos-infra

Infrastructure for everything that is not a frontend. CDK owns AWS; wrangler owns
the Cloudflare Workers; one script runs both.

```
~/Desktop/
  app.postos      Next.js dashboard  ──► Vercel   (not managed here)
  postos          "postly" landing   ──► Vercel   (not managed here)
  postos-agent    NestJS backend     ──► this package
  post-agent      NestJS backend     ──► this package, once cloned
  postos-infra    you are here
```

## What is where

| File | Holds |
|---|---|
| `lib/config.ts` | **The service registry.** Every deployable backend, its memory, timeouts, and secret names. Read this first. |
| `lib/backend-service.ts` | The per-service construct: API Lambda + Function URL, worker Lambda, SQS + DLQ, IAM. |
| `lib/shared-stack.ts` | Shared rate-limit table and the cost guardrail. |
| `bin/infra.ts` | Wires the registry into stacks. |
| `scripts/deploy.sh` | Build zips → `cdk deploy` → `wrangler deploy`. |
| `scripts/create-secrets.sh` | Writes SSM SecureString parameters (run once per service). |
| `workers/` | Cloudflare Workers, plus what Cloudflare things are *not* automated. |

Adding a backend is one entry in `lib/config.ts`. There is no second stack to write.

## First deploy

```bash
npm install
npx cdk bootstrap                            # once per account/region
./scripts/create-secrets.sh postos-agent     # prompts for each secret
./scripts/deploy.sh -c alertEmail=you@example.com
```

Day to day:

```bash
npm run diff                  # what would change
./scripts/deploy.sh           # build, deploy AWS, deploy Workers
./scripts/deploy.sh --skip-build --aws-only
```

Then set the `ApiUrl` output as `NEXT_PUBLIC_API_URL` in Vercel. The dashboard is
currently on `src/lib/mock`, so that wiring is still to do on its side.

## Why it costs nothing, and how to break that

Four choices carry the whole cost story. Each is commented at its definition, and
each is easy to undo without noticing:

1. **No VPC on any function.** Attaching one forces a NAT Gateway at ~$32/month —
   more than the EC2 instance this design avoids. It is also why the database must
   be Neon or Supabase over public TLS rather than RDS.
2. **DynamoDB is `PROVISIONED` at 25/25.** On-demand bills from the first request.
   The 25 units are the account's entire free allowance, which is also why the
   rate-limit table is shared across services rather than one per service.
3. **Function URLs, not API Gateway.** API Gateway's free tier is 12-month and has
   expired on any pre-2025 account.
4. **No provisioned concurrency.** It would fix cold starts and explicitly voids
   the Lambda free tier.

The $1 budget notification exists because of this list: the architecture is meant
to cost zero, so *any* charge means something above got undone. Pass `alertEmail`
or you will find out at the end of the month.

One real cost remains: CDK stages deployment zips in the bootstrap S3 bucket, and
the 5 GB S3 free tier is 12-month. A few hundred MB of assets is roughly a cent a
month. `cdk gc` prunes old ones.

## Secrets

Values live in SSM Parameter Store as SecureString and are read by the functions at
cold start. They are never passed as Lambda environment variables, because those
are stored in plaintext and readable by anyone who can describe the function — and
never in a CDK template, which is why CloudFormation's inability to create
SecureString parameters is convenient rather than annoying.

`create-secrets.sh` writes them; CDK only grants read plus `kms:Decrypt` scoped to
SSM. Rotating a secret needs no redeploy.

## When something breaks

- **Jobs vanish silently** → check the `DlqUrl` output. `maxReceiveCount` (3) must
  equal `DEFAULT_MAX_ATTEMPTS` in the backend's `queue.constants.ts`.
- **Rendered text is tofu boxes** → `FONTCONFIG_PATH` is missing, or the zip was
  built without fonts.
- **`sharp` throws on first render** → the zip's architecture does not match
  `lambda.Architecture.ARM_64`. Rebuild with `ARCH=arm64`.
- **Synth says no deployment package** → `cd ../postos-agent && npm run build:lambda`.
  It is reported as an error on that stack only, so other stacks still synth.
- **`cdk deploy` wants to replace the queue** → visibility timeout is derived from
  the worker timeout; changing one changes the other.

## Not managed here

Vercel (both frontends), R2 buckets, DNS, and the Cloudflare rate-limiting rule.
See `workers/README.md`. Codifying the Cloudflare side means moving to Terraform or
Pulumi, which have providers for both clouds — worth revisiting if the manual
surface grows past that table.
