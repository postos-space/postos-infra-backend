# Cloudflare Workers

CDK cannot manage Cloudflare, so Workers are deployed by wrangler and picked up by
`scripts/deploy.sh`, which runs `wrangler deploy` in every directory here that
contains a `wrangler.toml`.

## api-proxy

`api.postos.space` in front of the marketing-agent Function URL. A Function URL
cannot take a custom domain by itself, and API Gateway's free tier expires; this
costs nothing and puts the API behind the same edge as the sites.

After the first `./scripts/deploy.sh`, copy the `ApiUrl` output into `API_ORIGIN`
in `api-proxy/wrangler.toml` and deploy the Workers again:

```bash
./scripts/deploy.sh workers
curl https://api.postos.space/health
```

Until that value is set the Worker answers 503. The Function URL keeps working
directly either way.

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
| DNS records | Cloudflare → DNS | CNAME to the Lambda Function URL host |
| Rate-limiting rule | Security → WAF → Rate limiting | Free plan allows one rule |

The in-app DynamoDB limiter and a Cloudflare rule are not redundant: the edge rule
sheds obvious floods before they reach Lambda and burn the free tier, while the
application limiter is the one that knows *which user* is calling and can return
`x-ratelimit-*` headers.
