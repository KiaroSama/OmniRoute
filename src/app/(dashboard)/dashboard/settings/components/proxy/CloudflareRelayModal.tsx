"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button, Checkbox, Input, Modal } from "@/shared/components";
import Icon from "@/shared/components/Icon";
import Notice from "@/shared/components/Notice";

import type { ProxyItem } from "../proxyRegistryTypes";

interface CloudflareRelayModalProps {
  selected?: ProxyItem;
  isOpen: boolean;
  onClose: () => void;
  onDeployed: (poolProxyId: string, relayUrl: string) => void;
}

function initialProjectName(selected?: ProxyItem) {
  if (selected) return selected.relayInfo?.deployment?.projectName ?? "";
  return process.env.NEXT_PUBLIC_CLOUDFLARE_RELAY_DEFAULT_PROJECT || "omniroute-relay";
}

type DeploymentResponse = {
  success?: boolean;
  verified?: boolean;
  poolProxyId?: string;
  relayUrl?: string;
  error?: { message?: string; details?: { pending?: boolean } };
};

function failureMessage(data: DeploymentResponse, pending: string, failed: string) {
  const message = data.error?.message;
  return data.error?.details?.pending
    ? [message, pending].filter(Boolean).join(" ")
    : message || failed;
}

// Mirrors VercelRelayModal — shares the same x-relay-target/x-relay-auth
// header scheme on the wire, only the deployment surface differs.
export default function CloudflareRelayModal({
  isOpen,
  onClose,
  onDeployed,
  selected,
}: CloudflareRelayModalProps) {
  const t = useTranslations("settings");
  const [accountId, setAccountId] = useState("");
  const [apiToken, setApiToken] = useState("");
  const [projectName, setProjectName] = useState(() => initialProjectName(selected));
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const close = () => {
    request.current?.abort();
    setApiToken("");
    onClose();
  };

  const pending = selected?.relayInfo?.deployment?.pending;
  const [replaceAuth, setReplaceAuth] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isValid = () => {
    if (!accountId.trim() || !apiToken.trim()) {
      setError(t("cloudflareRelayCredsRequired"));
      return false;
    }
    if (selected && !projectName.trim()) {
      setError(t("cloudflareRelayNameRequired"));
      return false;
    }
    if (selected?.relayInfo?.authMissing && !pending && !replaceAuth) {
      setError(t("cloudflareConfirmReplacement"));
      return false;
    }
    return true;
  };

  const handleDeploy = async () => {
    if (request.current || !isValid()) return;
    const controller = new AbortController();
    request.current = controller;
    setDeploying(true);
    setError(null);
    try {
      const res = await fetch("/api/settings/proxy/cloudflare-deploy", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId: accountId.trim(),
          apiToken: apiToken.trim(),
          projectName: projectName.trim(),
          ...(selected ? { proxyId: selected.id, replaceAuth } : {}),
        }),
      });
      const data: DeploymentResponse = await res.json();
      // Closing a dialog may leave a resumable operation on the server.
      // Its late response must never affect a subsequent interaction.
      if (controller.signal.aborted) return;
      if (!res.ok || !data.success) {
        setError(
          failureMessage(data, t("cloudflareRelayPending"), t("cloudflareRelayDeployFailed"))
        );
      } else if (
        !data.poolProxyId ||
        !data.relayUrl ||
        (selected && (data.poolProxyId !== selected.id || data.verified !== true))
      ) {
        setError(t("cloudflareRelayPending"));
      } else {
        setApiToken("");
        onDeployed(data.poolProxyId, data.relayUrl);
        onClose();
      }
    } catch {
      if (!controller.signal.aborted) setError(t("cloudflareRelayPending"));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setDeploying(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      closeOnOverlay={false}
      title={
        <span className="flex items-center gap-2">
          <Icon name="cloud" />
          {t("cloudflareRelayModalTitle")}
        </span>
      }
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={close} disabled={deploying}>
            {t("cancel")}
          </Button>
          <Button variant="primary" size="sm" onClick={handleDeploy} loading={deploying}>
            {deploying ? t("cloudflareRelayDeploying") : t("cloudflareRelayDeploy")}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="rounded border border-warning/30 bg-warning-bg p-3 text-xs text-text-main space-y-1">
          <p>{t("cloudflareRelayWarning")}</p>
          <p className="text-text-muted">{t("cloudflareRelayTokenHowto")}</p>
        </div>

        {selected && (
          <div className="space-y-2 text-sm">
            <p>{t("cloudflareRelaySelected", { name: selected.name, host: selected.host })}</p>
            {selected.relayInfo?.authState === "undecryptable" && (
              <p className="text-warning">{t("cloudflareRestoreKey")}</p>
            )}
            {pending ? (
              <p>{t("cloudflareRelayPending")}</p>
            ) : (
              <Checkbox
                id="cloudflare-replace-auth"
                label={t("cloudflareReplaceAuth")}
                checked={replaceAuth}
                disabled={deploying}
                onChange={(event) => setReplaceAuth(event.target.checked)}
              />
            )}
          </div>
        )}
        <div className="space-y-3">
          <Input
            id="cloudflare-account-id"
            type="text"
            label={t("cloudflareRelayAccountIdLabel")}
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
            placeholder="your-cloudflare-account-id"
            hint={t("cloudflareRelayAccountIdHint")}
          />
          <Input
            id="cloudflare-api-token"
            type="password"
            label={t("cloudflareRelayApiTokenLabel")}
            value={apiToken}
            onChange={(e) => setApiToken(e.target.value)}
            placeholder="cloudflare-api-token"
            hint={t("cloudflareRelayApiTokenHint")}
            autoComplete="off"
          />
          <Input
            id="cloudflare-project-name"
            type="text"
            label={t("cloudflareRelayProjectNameLabel")}
            value={projectName}
            onChange={(e) => setProjectName(e.target.value)}
            placeholder="omniroute-relay"
          />
        </div>

        {error && <Notice variant="critical">{error}</Notice>}

        <p className="text-xs text-text-muted">{t("cloudflareRelayFreeTierNote")}</p>
      </div>
    </Modal>
  );
}
