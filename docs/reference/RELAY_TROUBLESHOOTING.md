---
title: "Relay Troubleshooting"
version: 3.8.56
lastUpdated: 2026-12-14
---

# Relay Troubleshooting

## Check the selected row first

In **Settings → Proxy Pool**, find the endpoint used by your assignment and
click **Test**. A saved relay uses its own address and server-side credential.
A successful test proves that the probe worked. Check a normal routed request
separately before resuming traffic.

| Finding                                              | What to do                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Auth missing or invalid                              | An empty value or a display mask such as `***` cannot authenticate. Recover the selected deployment.         |
| Cannot decrypt locally                               | Restore the original `STORAGE_ENCRYPTION_KEY` and restart. Check again before considering replacement.       |
| Relay rejected its credential                        | The selected Worker rejected a separate self-check. Confirm the endpoint and recover the same row if needed. |
| Relay accepted its credential but the request failed | Check hosting access and the upstream service. Keep the credential.                                          |
| Unknown origin of a 401 or 403                       | Check the hosting policy, target and relay. The HTTP status alone cannot identify the source.                |
| Deployment pending                                   | Resume with the original account, Worker and selection. See the interruption procedure below.                |

Updated Cloudflare Workers answer a direct, target-free check. An older Worker,
Deno or Vercel relay can still forward traffic without this check. A missing
check response leaves the source of the rejection unknown.

## Recover an existing Cloudflare Worker

Use this procedure for a damaged entry or as an optional live smoke test on
a Worker you administer. A deployment replaces the Worker code. Verify the
account and Worker before proceeding.

1. Follow the [database backup procedure](../ops/DATABASE_GUIDE.md#backup-and-recovery).
   Run `omniroute backup create --name before-relay-recovery`, verify the
   backup and keep your configuration and stored keys in a secure place.
2. Install the corrected build and restart with your existing keys. Keep
   `STORAGE_ENCRYPTION_KEY`, `JWT_SECRET` and `API_KEY_SECRET` unchanged.
3. Note the selected proxy ID, hostname, status, region, assignments and pool
   position. Check the row's badge and click **Test**. Keep the credential if
   the endpoint works. Point a relay only at a host you trust.
4. For a damaged row, click **Repair** on that row. Use **Redeploy** to
   update a healthy Worker. Enter the Cloudflare account ID, the exact Worker
   name and a token with Workers Scripts edit permission for that account.
   The token is used for this request only. An existing custom hostname must
   be an enabled Cloudflare Worker Custom Domain for that production script.
   It can stay in use with the default workers.dev endpoint disabled.
5. Leave replacement off for a healthy credential. Confirm replacement for
   a lost or rejected one after checking the address and original key. A mask
   contains no recoverable secret. Wait for verification at the configured
   endpoint. Resolve an identity conflict by selecting the intended row.
   Duplicate entries and their assignments stay in place.
6. Click **Test** on the same ID, then make one normal request through an
   assigned scope. Check the proxy traffic view to confirm that this row
   handled the request. For a pool, verify which member served the request.
7. Reload, restart OmniRoute, then recheck the ID, address, assignments and
   pool position. Run **Test** again. No database edits or token dumps are
   needed.

### Interrupted deployment

OmniRoute saves a pending credential locally before it uploads the Worker.
It keeps the previous credential active until the configured endpoint accepts
the new one. The Worker may already have switched, so routed traffic can fail
until recovery finishes.

If the upload times out, verification fails or OmniRoute restarts, fix any
reported storage, permission or endpoint problem first. Reopen the same
row and use the same account and Worker name to resume. For an interrupted
first deployment with no row yet, use **Deploy Cloudflare Relay** with that
same account and name. If another attempt is running, let it finish. A
crashed attempt releases its claim after one minute. Each retry uses the
saved pending credential.

Keep the database and the original storage key together. Rolling back the
application or restoring an earlier database cannot roll back a remote
credential change. Finish reconciliation before any rollback. Do not delete
the Worker, registry entry, pool or assignments to clear a pending operation.

## Other backends and stored credentials

Cloudflare, Deno and Vercel keep their relay credential in server-owned JSON
fields. Managed credentials use `relayAuthEnc` with storage encryption enabled
and `relayAuth` otherwise. Ordinary edits retain those fields. Operator text
uses `userNotes`. A malformed private record that cannot be converted safely
requires an intact backup. Never paste a relay credential into the notes box.

Vercel and Deno use their own deployment dialogs. Verify the resulting
endpoint and review assignments before switching traffic. In particular, a
new Vercel deployment can have a different URL. In-place recovery described
above applies to Cloudflare.

## Management API

- `GET /api/settings/proxies` returns `relayInfo` with local credential state,
  repair mode and operator text. A known Cloudflare deployment also reports
  its Worker name and whether it is pending.
- `POST /api/settings/proxies/{id}/repair-relay` checks local readability.
  A 200 with `repaired: false` and `mode: "noop"` leaves storage unchanged.
  A 409 includes `error.details.authState` and `error.details.mode` for recovery.
- `POST /api/settings/proxy/cloudflare-deploy` takes the selected `proxyId`
  and optional `replaceAuth` alongside the Cloudflare deployment fields.
  Success includes `verified: true`, `poolProxyId` and `relayUrl`. A pending
  error includes an operation ID that can be used to locate the server log.

## Intermittent relay failures

Check the relay awareness headers returned by OmniRoute's auto-test probe
(see **Settings → Proxy Pool** and the `relayTested` / `relayAlive` counters):

- `x-relay-url` — which relay backend answered.
- `x-relay-mode` — `ts` | `bifrost` | `auto` for that request.
- `x-relay-attempts` — how many relay hops were tried before success.
- `x-relay-fallback` — `true` when the request fell back from the preferred
  backend to the TypeScript relay.

A high `x-relay-fallback` rate with low `relayAlive` means the sidecar
backend is unhealthy and you should either fix it or switch the relay backend
strategy to `ts` (see `RELAY_BACKEND_STRATEGY.md`).
