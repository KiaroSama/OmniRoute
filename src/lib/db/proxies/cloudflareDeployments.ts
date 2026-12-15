import { randomBytes, randomUUID } from "node:crypto";
import { getDbInstance } from "../core";
import { isEncryptionEnabled } from "../encryption";
import { insertProxyRow } from "../proxies";
import { mapProxyRow } from "./mappers";
import type { ProxyRegistryRecord } from "./types";
import {
  extractRelayAuth,
  hasEncryptedRelayCredential,
  protectedRelayAuth,
  relayCredential,
  withRelayAuth,
} from "./relayNotes";
import { bumpProxyRegistryGeneration } from "./registryGeneration";

export interface WorkerIdentity {
  accountId: string;
  projectName: string;
  proxyId?: string;
}
interface DeploymentRow {
  proxy_id: string | null;
  operation_id: string | null;
  pending_auth: string | null;
  lease_until: number;
  generation: number;
}

export class DeploymentError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const environment = "production";
const changed = "The deployment changed. Reload the registry and select the intended relay.";

function deployment({ accountId, projectName }: WorkerIdentity) {
  return getDbInstance()
    .prepare(
      "SELECT proxy_id, operation_id, pending_auth, lease_until, generation FROM proxy_relay_deployments WHERE account_id=? AND script_name=? AND environment=?"
    )
    .get(accountId, projectName, environment) as DeploymentRow | undefined;
}

function selectedProxy(id: string) {
  const row = getDbInstance().prepare("SELECT * FROM proxy_registry WHERE id=?").get(id);
  if (!row) throw new DeploymentError(404, "Selected proxy not found.");
  const proxy = mapProxyRow(row);
  if (proxy.type !== "cloudflare" || proxy.port !== 443)
    throw new DeploymentError(409, "Select a Cloudflare relay on port 443.");
  return proxy;
}

/** Public dashboard fields exclude both the account ID and protected material. */
export function cloudflareDeploymentInfo() {
  const rows = getDbInstance()
    .prepare(
      "SELECT proxy_id, script_name, operation_id IS NOT NULL AS pending FROM proxy_relay_deployments WHERE proxy_id IS NOT NULL"
    )
    .all() as { proxy_id: string; script_name: string; pending: number }[];
  return new Map(
    rows.map((row) => [
      row.proxy_id,
      { projectName: row.script_name, pending: Boolean(row.pending) },
    ])
  );
}

export function inspectDeployment(target: WorkerIdentity) {
  const current = deployment(target);
  const proxy = target.proxyId ? selectedProxy(target.proxyId) : undefined;
  if (current && current.proxy_id !== (proxy?.id ?? null)) {
    throw new DeploymentError(
      409,
      "Worker already registered or pending. Select its existing entry, or resume the original deployment."
    );
  }
  if (
    proxy &&
    !current &&
    getDbInstance().prepare("SELECT 1 FROM proxy_relay_deployments WHERE proxy_id=?").get(proxy.id)
  ) {
    throw new DeploymentError(409, "The selected relay belongs to another Worker or account.");
  }
  if (current && current.lease_until > Date.now())
    throw new DeploymentError(409, "Deployment already in progress. Retry after it finishes.");
  return { proxy, current };
}

function resumeCredential(pending: string) {
  // A retry must use the original token, even if storage protection was
  // enabled after the first attempt. Reject unreadable pending material.
  const { value, state } = relayCredential(pending);
  if (!value) {
    throw new DeploymentError(
      409,
      "Restore the original storage key to resume the pending deployment."
    );
  }
  return state === "plaintext" && isEncryptionEnabled() ? protectedRelayAuth(value) : pending;
}

function requireProtection(active: string | null | undefined, pending: string | null | undefined) {
  if (
    !isEncryptionEnabled() &&
    (hasEncryptedRelayCredential(active) || hasEncryptedRelayCredential(pending))
  ) {
    throw new DeploymentError(
      409,
      "Restore the configured encryption key before recovering this relay."
    );
  }
}

function prepareCredential(
  proxy: ProxyRegistryRecord | undefined,
  saved: string | null | undefined,
  replaceAuth: boolean
) {
  requireProtection(proxy?.notes, saved);
  const active = extractRelayAuth(proxy?.notes);
  if (!saved && proxy && !active && !replaceAuth) {
    throw new DeploymentError(409, "Confirm credential replacement to recover the selected relay.");
  }
  const pending = saved
    ? resumeCredential(saved)
    : protectedRelayAuth(!replaceAuth && active ? active : randomBytes(24).toString("hex"));
  const auth = extractRelayAuth(pending);
  if (!auth) throw new DeploymentError(409, "Cannot read the pending relay credential.");
  if (auth !== active) withRelayAuth(proxy?.notes ?? null, pending);
  return { auth, pending };
}

export function claimDeployment(
  target: WorkerIdentity,
  host: string,
  replaceAuth: boolean,
  expectedGeneration: number | undefined
) {
  const db = getDbInstance();
  return db.transaction(() => {
    const { proxy, current } = inspectDeployment(target);
    // A completed promotion clears operation_id. Compare the durable generation
    // so a slow preflight cannot claim a second rotation after that promotion.
    if (current?.generation !== expectedGeneration || (proxy && proxy.host !== host))
      throw new DeploymentError(409, changed);
    if (
      !proxy &&
      db
        .prepare("SELECT 1 FROM proxy_registry WHERE type='cloudflare' AND lower(host)=lower(?)")
        .get(host)
    ) {
      throw new DeploymentError(
        409,
        "A registry entry already uses this Worker. Select it for recovery."
      );
    }
    const { auth, pending } = prepareCredential(proxy, current?.pending_auth, replaceAuth);
    const operationId = current?.operation_id ?? randomUUID();
    const leaseId = randomUUID();
    // The route has a shorter hard deadline. A crash leaves the same pending
    // operation reclaimable, even by a different process.
    db.prepare(
      `INSERT INTO proxy_relay_deployments
      (account_id,script_name,environment,proxy_id,operation_id,pending_auth,lease_id,lease_until)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(account_id,script_name,environment) DO UPDATE SET
      operation_id=excluded.operation_id,pending_auth=excluded.pending_auth,
      generation=proxy_relay_deployments.generation+1,
      lease_id=excluded.lease_id,lease_until=excluded.lease_until`
    ).run(
      target.accountId,
      target.projectName,
      environment,
      proxy?.id ?? null,
      operationId,
      pending,
      leaseId,
      Date.now() + 60_000
    );
    return {
      operationId,
      leaseId,
      auth,
      host,
      proxyId: proxy?.id,
      projectName: target.projectName,
    };
  })();
}

type Claim = ReturnType<typeof claimDeployment>;

export function releaseDeployment({ operationId, leaseId }: Claim) {
  getDbInstance()
    .prepare(
      "UPDATE proxy_relay_deployments SET lease_id=NULL,lease_until=0 WHERE operation_id=? AND lease_id=?"
    )
    .run(operationId, leaseId);
}

export function promoteDeployment(claim: Claim) {
  const db = getDbInstance();
  const id = db.transaction(() => {
    const row = db
      .prepare(
        "SELECT pending_auth FROM proxy_relay_deployments WHERE operation_id=? AND lease_id=? AND lease_until>?"
      )
      .get(claim.operationId, claim.leaseId, Date.now()) as { pending_auth: string } | undefined;
    if (!row || extractRelayAuth(row.pending_auth) !== claim.auth)
      throw new DeploymentError(409, changed);
    const now = new Date().toISOString();
    const proxyId = claim.proxyId ?? randomUUID();
    if (claim.proxyId) {
      const proxy = selectedProxy(claim.proxyId);
      if (proxy.host !== claim.host) throw new DeploymentError(409, changed);
      if (extractRelayAuth(proxy.notes) !== claim.auth) {
        const notes = withRelayAuth(proxy.notes, row.pending_auth);
        db.prepare("UPDATE proxy_registry SET notes=?,updated_at=? WHERE id=?").run(
          notes,
          now,
          proxyId
        );
      }
    } else {
      if (
        db
          .prepare("SELECT 1 FROM proxy_registry WHERE type='cloudflare' AND lower(host)=lower(?)")
          .get(claim.host)
      )
        throw new DeploymentError(409, changed);
      insertProxyRow(
        db,
        proxyId,
        {
          type: "cloudflare",
          name: "Cloudflare Relay (" + claim.projectName + ")",
          host: claim.host,
          port: 443,
          source: "cloudflare-relay",
          notes: row.pending_auth,
        },
        now
      );
    }
    const promoted = db
      .prepare(
        `UPDATE proxy_relay_deployments SET proxy_id=?,operation_id=NULL,pending_auth=NULL,
      lease_id=NULL,lease_until=0 WHERE operation_id=? AND lease_id=?`
      )
      .run(proxyId, claim.operationId, claim.leaseId);
    if (promoted.changes !== 1) throw new DeploymentError(409, changed);
    return proxyId;
  })();
  bumpProxyRegistryGeneration();
  return id;
}
