# Cloudflare Workers

CDK cannot manage Cloudflare, so Workers are deployed by wrangler and picked up by
`scripts/deploy.sh`, which runs `wrangler deploy` in every directory here that
contains a `wrangler.toml`.

## Adding the existing image Worker

The AI backdrop Worker is already deployed at
`https://postos.krishnamohank974.workers.dev/` — it is what `CLOUDFLARE_IMAGE_API_URL`
points to. To bring it under this package:

```bash
cd workers
git clone <worker-repo> image-worker      # or move the existing source here
```

It needs a `wrangler.toml` with at least:

```toml
name = "postos"
main = "src/index.ts"
compatibility_date = "2026-01-01"
```

Secrets go in with `wrangler secret put`, not in the toml — the same reasoning as
SSM on the AWS side.

## Not managed by any tool here

These are created once by hand and change rarely. Documented rather than
automated, because a Terraform/Pulumi migration is the only way to codify them and
that is a bigger change than it buys:

| Resource | Where | Notes |
|---|---|---|
| R2 bucket `postos-assets` | Cloudflare dashboard → R2 | 10 GB and egress free, no expiry |
| R2 API token | R2 → Manage API tokens | Values go to SSM via `create-secrets.sh` |
| DNS records | Cloudflare → DNS | CNAME to the Lambda Function URL host |
| Rate-limiting rule | Security → WAF → Rate limiting | Free plan allows one rule |

The in-app DynamoDB limiter and a Cloudflare rule are not redundant: the edge rule
sheds obvious floods before they reach Lambda and burn the free tier, while the
application limiter is the one that knows *which user* is calling and can return
`x-ratelimit-*` headers.
