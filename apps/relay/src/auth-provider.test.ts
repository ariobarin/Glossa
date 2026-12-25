import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { Response } from "express";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  requireAuth,
  subjectIsAllowedIdentity,
  type AuthenticatedRequest,
} from "./auth.js";
import { loadConfig } from "./config.js";
import type { RelaySecurityEvent } from "./security-event.js";

function config(environment: NodeJS.ProcessEnv = {}) {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://test:test@localhost:5432/test",
    GLOSSA_PUBLIC_ORIGIN: "https://mcp.glossa.test",
    GLOSSA_AUTH0_ISSUER: "https://identity.glossa.test/",
    GLOSSA_AUTH0_AUDIENCE: "https://mcp.glossa.test/",
    ...environment,
  });
}

test("emits identifier-free OAuth failure events", async () => {
  const events: RelaySecurityEvent[] = [];
  const middleware = requireAuth(
    config(),
    "glossa:access",
    (event) => events.push(event),
  );
  let statusCode = 0;
  let responseBody: unknown;
  const request = {
    header: () => undefined,
  } as unknown as AuthenticatedRequest;
  const response = {
    setHeader: () => response,
    status: (code: number) => {
      statusCode = code;
      return response;
    },
    json: (body: unknown) => {
      responseBody = body;
      return response;
    },
  } as unknown as Response;
  let nextCalled = false;

  await middleware(request, response, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(statusCode, 401);
  assert.deepEqual(responseBody, { error: "authentication_required" });
  assert.deepEqual(events, [{
    event: "relay_security_event",
    surface: "mcp_oauth",
    category: "authentication_required",
  }]);
  assert.deepEqual(Object.keys(events[0]!).sort(), ["category", "event", "surface"]);
});

test("a signing-key outage is temporary, not an invalid token", async (t) => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "current", alg: "RS256" };
  let available = false;
  const provider = createServer((_request, response) => {
    response.writeHead(available ? 200 : 503, { "Content-Type": "application/json" });
    response.end(JSON.stringify(available ? { keys: [jwk] } : {}));
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    provider.closeAllConnections();
    provider.close();
  });
  const issuer = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/`;
  const audience = "https://mcp.glossa.test/";
  const sign = (kid: string) =>
    new SignJWT({ scope: "glossa:access" })
      .setProtectedHeader({ alg: "RS256", kid })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject("google-oauth2|account")
      .setExpirationTime("5m")
      .sign(privateKey);

  const events: RelaySecurityEvent[] = [];
  const middleware = requireAuth(
    config({ GLOSSA_AUTH0_ISSUER: issuer }),
    "glossa:access",
    (event) => events.push(event),
  );
  const send = async (token: string) => {
    const result = { status: 0, headers: new Map<string, string>(), admitted: false };
    const response = {
      setHeader: (name: string, value: string) => result.headers.set(name, value),
      status: (code: number) => {
        result.status = code;
        return response;
      },
      json: () => response,
    } as unknown as Response;
    const request = {
      header: () => `Bearer ${token}`,
    } as unknown as AuthenticatedRequest;
    await middleware(request, response, () => {
      result.admitted = true;
    });
    return result;
  };

  const valid = await sign("current");
  const outage = await send(valid);
  assert.equal(outage.status, 503);
  assert.equal(outage.headers.has("WWW-Authenticate"), false);
  assert.equal(outage.headers.get("Retry-After"), "5");

  available = true;
  assert.equal((await send(valid)).admitted, true);

  const unknownKey = await send(await sign("retired"));
  assert.equal(unknownKey.status, 401);
  assert.match(unknownKey.headers.get("WWW-Authenticate") ?? "", /error="invalid_token"/);
  assert.deepEqual(events.map((event) => event.category), [
    "signing_keys_unavailable",
    "invalid_token",
  ]);
});

test("managed identity defaults to Google subjects", () => {
  const managed = config();

  assert.deepEqual(managed.GLOSSA_AUTH0_ALLOWED_SUBJECT_PREFIXES, [
    "google-oauth2|",
  ]);
  assert.deepEqual(managed.GLOSSA_AUTH0_ALLOWED_SUBJECTS, []);
  assert.equal(
    subjectIsAllowedIdentity(managed, "google-oauth2|123456789"),
    true,
  );
  assert.equal(subjectIsAllowedIdentity(managed, "auth0|reviewer"), false);
});

test("managed review can allow one exact database identity alongside Google", () => {
  const reviewReady = config({
    GLOSSA_AUTH0_ALLOWED_SUBJECTS: "auth0|openai-reviewer",
  });

  assert.deepEqual(reviewReady.GLOSSA_AUTH0_ALLOWED_SUBJECT_PREFIXES, [
    "google-oauth2|",
  ]);
  assert.deepEqual(reviewReady.GLOSSA_AUTH0_ALLOWED_SUBJECTS, [
    "auth0|openai-reviewer",
  ]);
  assert.equal(
    subjectIsAllowedIdentity(reviewReady, "google-oauth2|123456789"),
    true,
  );
  assert.equal(
    subjectIsAllowedIdentity(reviewReady, "auth0|openai-reviewer"),
    true,
  );
  assert.equal(subjectIsAllowedIdentity(reviewReady, "auth0|other-user"), false);
  assert.equal(subjectIsAllowedIdentity(reviewReady, "github|123456789"), false);
});

test("rejects the removed singular subject-prefix setting", () => {
  assert.throws(
    () => config({ GLOSSA_AUTH0_ALLOWED_SUBJECT_PREFIX: "github|" }),
    /has been removed.*GLOSSA_AUTH0_ALLOWED_SUBJECT_PREFIXES/,
  );
});

test("provider prefix configuration rejects ambiguous or unsafe values", () => {
  assert.throws(
    () => config({ GLOSSA_AUTH0_ALLOWED_SUBJECT_PREFIXES: "google-oauth2" }),
    /Auth0 subject prefix must end with \|/,
  );
  assert.throws(
    () => config({ GLOSSA_AUTH0_ALLOWED_SUBJECT_PREFIXES: "google-oauth2|," }),
  );
  assert.throws(
    () =>
      config({
        GLOSSA_AUTH0_ALLOWED_SUBJECT_PREFIXES: "google-oauth2|,google-oauth2|",
      }),
    /Auth0 subject prefixes must be unique/,
  );
});

test("exact identity configuration rejects malformed and duplicate subjects", () => {
  assert.throws(
    () => config({ GLOSSA_AUTH0_ALLOWED_SUBJECTS: "auth0|" }),
    /provider prefix and user identifier/,
  );
  assert.throws(
    () => config({ GLOSSA_AUTH0_ALLOWED_SUBJECTS: "auth0|reviewer," }),
  );
  assert.throws(
    () =>
      config({
        GLOSSA_AUTH0_ALLOWED_SUBJECTS: "auth0|reviewer,auth0|reviewer",
      }),
    /Exact Auth0 subjects must be unique/,
  );
  assert.throws(
    () => config({ GLOSSA_AUTH0_ALLOWED_SUBJECTS: "auth0|reviewer name" }),
    /provider prefix and user identifier/,
  );
});
