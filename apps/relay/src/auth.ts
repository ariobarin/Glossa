import type { NextFunction, Request, Response } from "express";
import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import type { RelayConfig } from "./config.js";
import {
  consoleRelaySecuritySink,
  emitRelaySecurityEvent,
  type RelaySecuritySink,
  type RelaySecuritySurface,
} from "./security-event.js";

class SigningKeysUnavailableError extends Error {}

const jwksByIssuer = new Map<string, JWTVerifyGetKey>();

/**
 * Separates a token the published keys reject from keys the relay could not
 * fetch, so an identity-provider outage is not reported as a bad token.
 */
function jwksForIssuer(issuer: string): JWTVerifyGetKey {
  const existing = jwksByIssuer.get(issuer);
  if (existing) return existing;
  const remote = createRemoteJWKSet(
    new URL(".well-known/jwks.json", issuer),
    { timeoutDuration: 5_000 },
  );
  const getKey: JWTVerifyGetKey = async (header, token) => {
    try {
      return await remote(header, token);
    } catch (error) {
      if (
        error instanceof errors.JWKSNoMatchingKey ||
        error instanceof errors.JWKSMultipleMatchingKeys ||
        error instanceof errors.JOSENotSupported
      ) {
        throw error;
      }
      throw new SigningKeysUnavailableError();
    }
  };
  jwksByIssuer.set(issuer, getKey);
  return getKey;
}

export interface AuthenticatedRequest extends Request {
  auth?: {
    subject: string;
    scopes: Set<string>;
    claims: JWTPayload;
  };
}

export function subjectIsAllowedIdentity(
  config: RelayConfig,
  subject: string,
): boolean {
  return (
    config.GLOSSA_AUTH0_ALLOWED_SUBJECTS.includes(subject) ||
    config.GLOSSA_AUTH0_ALLOWED_SUBJECT_PREFIXES.some((prefix) =>
      subject.startsWith(prefix),
    )
  );
}

function bearerToken(request: Request): string | null {
  const header = request.header("authorization");
  if (!header) return null;
  const [scheme, token] = header.split(/\s+/, 2);
  return scheme?.toLowerCase() === "bearer" && token ? token : null;
}

function scopes(payload: JWTPayload): Set<string> {
  const claim = typeof payload.scope === "string" ? payload.scope : "";
  return new Set(claim.split(/\s+/).filter(Boolean));
}

function authenticationChallenge(
  config: RelayConfig,
  error?: "invalid_token" | "insufficient_scope",
  requiredScope?: string,
): string {
  const origin = config.GLOSSA_PUBLIC_ORIGIN.replace(/\/$/, "");
  const parameters = [
    `resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
    ...(error ? [`error="${error}"`] : []),
    ...(requiredScope ? [`scope="${requiredScope}"`] : []),
  ];
  return `Bearer ${parameters.join(", ")}`;
}

function securitySurface(
  config: RelayConfig,
  requiredScope: string | undefined,
): RelaySecuritySurface {
  return requiredScope === config.GLOSSA_MCP_REQUIRED_SCOPE
    ? "mcp_oauth"
    : "device_enrollment_oauth";
}

export function requireAuth(
  config: RelayConfig,
  requiredScope?: string,
  securitySink?: RelaySecuritySink,
) {
  const issuer = config.GLOSSA_AUTH0_ISSUER.endsWith("/")
    ? config.GLOSSA_AUTH0_ISSUER
    : `${config.GLOSSA_AUTH0_ISSUER}/`;
  const jwks = jwksForIssuer(issuer);
  const surface = securitySurface(config, requiredScope);
  const activeSecuritySink = securitySink ??
    (config.NODE_ENV === "production" ? consoleRelaySecuritySink : undefined);

  return async (
    request: AuthenticatedRequest,
    response: Response,
    next: NextFunction,
  ): Promise<void> => {
    const token = bearerToken(request);
    if (!token) {
      emitRelaySecurityEvent(
        activeSecuritySink,
        surface,
        "authentication_required",
      );
      response.setHeader(
        "WWW-Authenticate",
        authenticationChallenge(config),
      );
      response.status(401).json({ error: "authentication_required" });
      return;
    }

    try {
      const verified = await jwtVerify(token, jwks, {
        issuer,
        audience: config.GLOSSA_AUTH0_AUDIENCE,
      });
      if (!verified.payload.sub) throw new Error("Missing subject.");
      if (!subjectIsAllowedIdentity(config, verified.payload.sub)) {
        emitRelaySecurityEvent(
          activeSecuritySink,
          surface,
          "identity_not_allowed",
        );
        response.status(403).json({ error: "identity_provider_not_allowed" });
        return;
      }
      const grantedScopes = scopes(verified.payload);
      if (requiredScope && !grantedScopes.has(requiredScope)) {
        emitRelaySecurityEvent(
          activeSecuritySink,
          surface,
          "insufficient_scope",
        );
        response.setHeader(
          "WWW-Authenticate",
          authenticationChallenge(config, "insufficient_scope", requiredScope),
        );
        response.status(403).json({ error: "insufficient_scope" });
        return;
      }
      request.auth = {
        subject: verified.payload.sub,
        scopes: grantedScopes,
        claims: verified.payload,
      };
      next();
    } catch (error) {
      if (error instanceof SigningKeysUnavailableError) {
        emitRelaySecurityEvent(
          activeSecuritySink,
          surface,
          "signing_keys_unavailable",
        );
        // A 401 here would make clients discard a valid token and sign in again.
        response.setHeader("Retry-After", "5");
        response.status(503).json({ error: "identity_provider_unavailable" });
        return;
      }
      emitRelaySecurityEvent(
        activeSecuritySink,
        surface,
        "invalid_token",
      );
      response.setHeader(
        "WWW-Authenticate",
        authenticationChallenge(config, "invalid_token"),
      );
      response.status(401).json({ error: "invalid_token" });
    }
  };
}
