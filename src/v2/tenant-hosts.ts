// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The parent domains whose subdomains are tenant hosts, `<namespace>.<parent>`:
 * Shared Cloud's prod, stage and internal environments. These are the
 * environments where AGS itself binds the namespace to the host (IAM's
 * `SUBDOMAIN_VALIDATION_ENABLED`). Everywhere else (`development.accelbyte.io`,
 * `stage.accelbyte.io`, private clouds, custom domains, and these parents
 * themselves) the host's leading label is an environment or a domain name,
 * not a namespace.
 */
export const DEFAULT_TENANT_PARENT_DOMAINS: readonly string[] = [
  "prod.gamingservices.accelbyte.io",
  "stage.gamingservices.accelbyte.io",
  "internal.gamingservices.accelbyte.io",
];

/** Parses `MCP_TENANT_PARENT_DOMAINS`: comma-separated, case-insensitive. */
export function parseTenantParentDomains(raw: string): string[] {
  return raw
    .split(",")
    .map((domain) =>
      domain
        .trim()
        .toLowerCase()
        .replace(/^\.+|\.+$/g, ""),
    )
    .filter((domain) => domain.length > 0);
}

/**
 * Whether `host` is a tenant host: a strict subdomain of one of `parents`.
 * Any depth counts, so a deeper host is still compared with its own leading
 * label instead of skipping the check.
 */
export function isTenantHost(
  host: string,
  parents: readonly string[],
): boolean {
  const normalized = host.toLowerCase();
  return parents.some((parent) => normalized.endsWith(`.${parent}`));
}
