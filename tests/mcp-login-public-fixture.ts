import type { CheckedFetch } from "../src/mcp/link.ts";

export const PUBLIC_MCP_URL = "https://mcp.example.com/mcp";
export const PUBLIC_API_ORIGIN = "https://api.example.com";
export const PUBLIC_LOGIN_ORIGIN = "https://login.example.com";
export const PUBLIC_OTHER_ORIGIN = "https://other.example.com";

export type PublicHostName = "api" | "login" | "other";

export interface PublicLoginState {
  tokenHost: PublicHostName;
  registrationHost: PublicHostName;
  loginPageHost: PublicHostName;
  revocationHost: PublicHostName;
  registrationStatus: number;
}

export interface PublicRequest {
  method: string;
  url: string;
  body: string;
}

export interface PublicLoginEnv {
  state: PublicLoginState;
  requests: PublicRequest[];
  accessValues: string[];
  refreshValues: string[];
  fetch: CheckedFetch;
}

const originOf = (host: PublicHostName): string =>
  host === "api" ? PUBLIC_API_ORIGIN : host === "login" ? PUBLIC_LOGIN_ORIGIN : PUBLIC_OTHER_ORIGIN;

export const loginValue = (prefix: string, tag: string): string =>
  [prefix, "public", tag, "1234567890"].join("-");

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export function startPublicLoginEnv(initial: Partial<PublicLoginState> = {}): PublicLoginEnv {
  const state: PublicLoginState = {
    tokenHost: "api",
    registrationHost: "api",
    loginPageHost: "login",
    revocationHost: "login",
    registrationStatus: 201,
    ...initial,
  };
  const requests: PublicRequest[] = [];
  const accessValues: string[] = [];
  const refreshValues: string[] = [];
  let tokenRounds = 0;
  let registrationRounds = 0;

  const fetch: CheckedFetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    requests.push({ method, url: url.href, body });

    if (url.origin === "https://mcp.example.com" && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return jsonResponse(200, { resource: PUBLIC_MCP_URL, authorization_servers: [PUBLIC_API_ORIGIN] });
    }
    if (url.origin === PUBLIC_API_ORIGIN && url.pathname === "/.well-known/oauth-authorization-server") {
      return jsonResponse(200, {
        issuer: PUBLIC_API_ORIGIN,
        authorization_endpoint: `${originOf(state.loginPageHost)}/authorize`,
        token_endpoint: `${originOf(state.tokenHost)}/token`,
        registration_endpoint: `${originOf(state.registrationHost)}/register`,
        revocation_endpoint: `${originOf(state.revocationHost)}/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.pathname === "/register" && method === "POST") {
      if (state.registrationStatus < 200 || state.registrationStatus >= 300) {
        return new Response("Forbidden", {
          status: state.registrationStatus,
          headers: { "content-type": "text/plain" },
        });
      }
      const parsed = JSON.parse(body) as Record<string, unknown>;
      registrationRounds += 1;
      return jsonResponse(201, {
        client_id: `client-public-${registrationRounds}-123456`,
        redirect_uris: parsed["redirect_uris"],
        grant_types: parsed["grant_types"],
        response_types: parsed["response_types"],
        token_endpoint_auth_method: "none",
        application_type: parsed["application_type"],
      });
    }
    if (url.pathname === "/token" && method === "POST") {
      tokenRounds += 1;
      const access = loginValue("acc", String(tokenRounds));
      const refresh = loginValue("ref", String(tokenRounds));
      accessValues.push(access);
      refreshValues.push(refresh);
      return jsonResponse(200, {
        access_token: access,
        refresh_token: refresh,
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    if (url.pathname === "/revoke" && method === "POST") {
      return new Response(null, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  return { state, requests, accessValues, refreshValues, fetch };
}

export async function drivePublicLoginCallback(authUrl: URL, issuer = PUBLIC_API_ORIGIN): Promise<void> {
  const back = new URL(authUrl.searchParams.get("redirect_uri")!);
  back.searchParams.set("code", loginValue("code", String(Date.now())));
  back.searchParams.set("state", authUrl.searchParams.get("state")!);
  back.searchParams.set("iss", issuer);
  await fetch(back);
}

export async function catchLoginError(promise: Promise<unknown>): Promise<Error | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}
