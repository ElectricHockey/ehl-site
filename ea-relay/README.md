# EA matches relay

This Worker forwards authenticated requests only to EA's NHL club matches endpoint. EA may also block Cloudflare, so successful deployment does not guarantee that imports work.

## Cloudflare setup

1. In Workers & Pages, connect the `ElectricHockey/ehl-site` GitHub repository. Select the branch containing `ea-relay`; until merged, use `electrichockey-add-awards-admin-panel`.
2. Set the build root directory to `ea-relay`, leave the build command empty, and use `npx wrangler deploy` as the deploy command. The Worker is named `ehl-ea-relay`.
3. Generate a private key locally with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Under the Worker's settings, add it as a runtime secret named `RELAY_KEY` and deploy the Worker. Never commit or share the key.
4. In the Vercel project's environment variables, set `EA_PROXY_URL` as a secret for Production to `https://YOUR-WORKER.workers.dev/YOUR_KEY`, replacing both placeholders. Use only the base URL and key, not the EA endpoint path. Redeploy Vercel for the change to take effect.
5. On the deployed site, try Pick EA Match for a game with an EA club ID. If it still fails, EA may be blocking the Worker; inspect the response and try a different relay host.

The key is embedded in the relay URL because the site currently forwards no relay authorization header. URLs can be recorded by platform logs, so restrict access to logs and rotate the key in both Cloudflare and Vercel if exposed. Do not share the configured URL.
