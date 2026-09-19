/**
 * api.postos.space -> the marketing-agent Lambda Function URL.
 *
 * A Function URL cannot carry a custom domain on its own, and API Gateway's free
 * tier expires. This is the free version of the same thing: Cloudflare already
 * terminates TLS for the zone, and the edge rate-limiting rule applies here too.
 *
 * API_ORIGIN is the ApiUrl output of `cdk deploy`, set with:
 *   npx wrangler secret put API_ORIGIN    (or [vars] in wrangler.toml)
 */
export interface Env {
  API_ORIGIN: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!env.API_ORIGIN) {
      return new Response('API_ORIGIN is not set on this Worker.', { status: 503 });
    }

    const incoming = new URL(request.url);
    const target = new URL(incoming.pathname + incoming.search, env.API_ORIGIN);

    // ponytail: a plain pass-through. No caching (every route is per-user), no
    // retries (the client owns that), no header rewriting — fetch sets Host, and
    // Cloudflare adds CF-Connecting-IP, which is the client IP the API rate-limits on.
    return fetch(new Request(target, request));
  },
};
