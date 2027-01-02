import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { StoredOAuthClientInformation, StoredOAuthTokens } from "@modelcontextprotocol/client";
import { sha256Hex } from "../../core/state-dir.ts";
import type { OutsideLayer } from "../../outside/item.ts";

export interface LoginIdentity {
  readonly server: string;
  readonly address: string;
  readonly layer: OutsideLayer;
  readonly projectRoot?: string;
}

export interface LoginKeyRecord {
  readonly v: 1;
  readonly lastIssuer?: string;
  readonly issuers: readonly string[];
}

export interface LoginServerRecord {
  readonly v: 1;
  readonly keys: readonly string[];
}

export interface LoginIssuerRecord {
  readonly v: 1;
  readonly issuer: string;
  readonly client?: StoredOAuthClientInformation;
  readonly tokens?: StoredOAuthTokens;
  readonly expiresAt?: number;
  readonly expiresInMs?: number;
  readonly resource?: string;
  readonly tokenEndpoint?: string;
  readonly revocationEndpoint?: string;
  readonly origins?: readonly string[];
  readonly tokenEndpointAuthMethodsSupported?: readonly string[];
  readonly authorizationResponseIssParameterSupported?: boolean;
}

function realProjectPath(projectRoot: string): string {
  const abs = resolve(projectRoot);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

export function loginWhere(identity: LoginIdentity): string {
  if (identity.layer === "user") return "user";
  if (!identity.projectRoot || identity.projectRoot.trim().length === 0) {
    throw new Error(`server "${identity.server}" is missing its project folder`);
  }
  return `${identity.layer}:${realProjectPath(identity.projectRoot)}`;
}

/** Opaque hash of exact address, server name, and defining layer/project path. */
export function loginIdentityKey(identity: LoginIdentity): string {
  const where = loginWhere(identity);
  return sha256Hex(JSON.stringify([identity.address, identity.server, where]));
}

export function issuerKeyHash(issuer: string): string {
  return sha256Hex(issuer);
}

export function loginServerKeyHash(identity: LoginIdentity): string {
  return sha256Hex(JSON.stringify([identity.server, loginWhere(identity)]));
}

export function serverEntryName(serverKeyHash: string): string {
  return `mcp:s:${serverKeyHash}`;
}

export function keyEntryName(keyHash: string): string {
  return `mcp:k:${keyHash}`;
}

export function issuerEntryName(keyHash: string, issuerHash: string): string {
  return `mcp:i:${keyHash}:${issuerHash}`;
}
