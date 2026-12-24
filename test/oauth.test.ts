import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/db.js";
import { resolveDirs } from "../src/paths.js";
import { TokenStore } from "../src/oauth/tokens.js";
import { defaultConfig } from "../src/config.js";
import { after, before, describe, it } from "node:test";
import { CIMD_MAX_BYTES, defaultMetadataFetcher } from "../src/oauth/clients.js";
import { signInFormCsp } from "../src/oauth/http.js";
import { isAllowedRedirectUri } from "../src/oauth/redirect.js";
import { Mutex, isPrivateIp } from "../src/util.js";
import { PASSPHRASE, REDIRECT, authorize, fullLogin, pkce, register, startTestServer, tokenRequest, type TestEnv } from "./helpers.js";

describe("metadata and 401", () => {
  let env: TestEnv;
  before(async () => void (env = await startTestServer()));
  after(() => env.cleanup());

  it("returns 401 with resource_metadata for unauthenticated /mcp", async () => {
    const r = await fetch(`${env.base}/mcp`, { method: "POST", body: "{}" });
    assert.equal(r.status, 401);
    const h = r.headers.get("www-authenticate")!;
    assert.match(h, /^Bearer /);
    assert.ok(h.includes(`resource_metadata="${env.base}/.well-known/oauth-protected-resource/mcp"`));
    assert.ok(h.includes('scope="michelle"'));
  });

  it("returns 401 for an invalid token", async () => {
    const r = await fetch(`${env.base}/mcp`, { method: "POST", headers: { Authorization: "Bearer nope" }, body: "{}" });
    assert.equal(r.status, 401);
    assert.ok(r.headers.get("www-authenticate")!.includes("resource_metadata="));
  });

  it("serves protected resource metadata on both paths", async () => {
    for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const r = await fetch(env.base + p);
      assert.equal(r.status, 200);
      const j: any = await r.json();
      assert.equal(j.resource, `${env.base}/mcp`);
      assert.deepEqual(j.authorization_servers, [env.base]);
      assert.deepEqual(j.scopes_supported, ["michelle"]);
      assert.deepEqual(j.bearer_methods_supported, ["header"]);
    }
  });

  it("serves authorization server metadata", async () => {
    const j: any = await (await fetch(`${env.base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(j.issuer, env.base);
    assert.equal(j.authorization_endpoint, `${env.base}/oauth/authorize`);
    assert.equal(j.token_endpoint, `${env.base}/oauth/token`);
    assert.equal(j.registration_endpoint, `${env.base}/oauth/register`);
    assert.deepEqual(j.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(j.grant_types_supported, ["authorization_code", "refresh_token"]);
    assert.deepEqual(j.token_endpoint_auth_methods_supported, ["none"]);
    assert.equal(j.client_id_metadata_document_supported, true);
  });

  it("rejects bad Origin with 403 and accepts allowed origins", async () => {
    for (const o of ["https://evil.example", "null", "http://localhost.evil.com", "https://claude.ai.evil.com"]) {
      const r = await fetch(`${env.base}/.well-known/oauth-protected-resource`, { headers: { Origin: o } });
      assert.equal(r.status, 403, o);
    }
    for (const o of ["https://claude.ai", "https://claude.com", "http://localhost:6274", "http://127.0.0.1:1234", new URL(env.base).origin]) {
      const r = await fetch(`${env.base}/.well-known/oauth-protected-resource`, { headers: { Origin: o } });
      assert.equal(r.status, 200, o);
    }
    const r = await fetch(`${env.base}/mcp`, { method: "POST", headers: { Origin: "https://evil.example" } });
    assert.equal(r.status, 403);
  });
});

describe("redirect allowlist unit", () => {
  it("accepts and rejects the expected URIs", () => {
    for (const u of ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback", "http://localhost/callback", "http://localhost:1234/callback", "http://127.0.0.1:55/callback"]) {
      assert.equal(isAllowedRedirectUri(u), true, u);
    }
    for (const u of [
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://chatgpt.com/connector/oauth/6mt_L_yi2KyC",
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-example",
      "https://oauth-redirect.googleusercontent.com/a/abc-123",
      "https://oauth-redirect-sandbox.googleusercontent.com/r/abc",
      "https://oauth-redirect-test.googleusercontent.com/a/abc",
      "https://antigravity.google/oauth-callback",
      "http://localhost:7777/oauth/callback",
      "http://127.0.0.1:7777/oauth/callback",
      "https://www.cursor.com/agents/mcp/oauth/callback",
      "http://localhost:8787/callback",
    ]) {
      assert.equal(isAllowedRedirectUri(u), true, u);
    }
    for (const u of [
      "https://chatgpt.com/connector/oauth/",
      "https://chatgpt.com/connector/oauth/a/b",
      "https://chatgpt.com/connector/oauth/..",
      "https://chatgpt.com/connector_platform_oauth_redirect?x=1",
      "https://chatgpt.com/connector_platform_oauth_redirect/x",
      "https://chatgpt.com.evil.example/connector_platform_oauth_redirect",
      "http://chatgpt.com/connector_platform_oauth_redirect",
      "https://oauth-redirect.googleusercontent.com/r/..",
      "https://oauth-redirect.googleusercontent.com/x/abc",
      "https://oauth-redirect.googleusercontent.com/r/a/b",
      "https://oauth-redirect.googleusercontent.com/r/abc?x=1",
      "https://oauth-redirect.googleusercontent.com.evil.example/r/abc",
      "https://evil.googleusercontent.com/r/abc",
      "https://oauth-redirect.googleusercontent.com:8443/r/abc",
      "http://localhost:1234/oauth/callback/x",
      "http://localhost:1234/oauth-callback",
      "https://cursor.com/agents/mcp/oauth/callback",
      "https://www.cursor.com/agents/mcp/oauth/callback/x",
      "http://www.cursor.com/agents/mcp/oauth/callback",
    ]) {
      assert.equal(isAllowedRedirectUri(u), false, u);
    }
    for (const u of [
      "https://claude.ai/api/mcp/auth_callback/x", "https://claude.ai/api/mcp/auth_callback?x=1", "https://evil.com/callback", "http://localhost:1234/other",
      "http://localhost:1234/callback?x=1", "https://localhost:1234/callback", "http://localhost.evil.com/callback", "http://user@localhost/callback",
      "http://[::1]:1/callback", "javascript:alert(1)", "", "http://claude.ai/api/mcp/auth_callback",
    ]) {
      assert.equal(isAllowedRedirectUri(u), false, u);
    }
    assert.equal(isAllowedRedirectUri(undefined), false);
  });

  it("classifies private addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.16.0.1", "169.254.1.1", "100.64.0.1", "::1", "fc00::1", "fe80::1", "::ffff:10.0.0.1", "0.0.0.0"]) assert.equal(isPrivateIp(ip), true, ip);
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700::1111"]) assert.equal(isPrivateIp(ip), false, ip);
  });

  it("isPrivateIp judges IPv4 addresses embedded in IPv6 forms", () => {
    const priv = ["::127.0.0.1", "::7f00:1", "::a00:1", "::ffff:7f00:1", "::ffff:a9fe:101", "0:0:0:0:0:ffff:c0a8:1",
      "2002:7f00:1::1", "2002:c0a8:101::", "64:ff9b::7f00:1", "64:ff9b::808:808", "::ffff:127.0.0.1"];
    for (const ip of priv) assert.equal(isPrivateIp(ip), true, ip);
    const pub = ["::ffff:808:808", "::ffff:8.8.8.8", "::808:808", "2002:808:808::1", "2606:4700::1111"];
    for (const ip of pub) assert.equal(isPrivateIp(ip), false, ip);
  });

  it("default CIMD fetcher refuses non-HTTPS and private literal hosts without network access", async () => {
    await assert.rejects(defaultMetadataFetcher("http://example.com/x"), /https/);
    await assert.rejects(defaultMetadataFetcher("https://127.0.0.1/x"), /private/);
    await assert.rejects(defaultMetadataFetcher("https://[::1]/x"), /private/);
    assert.equal(CIMD_MAX_BYTES, 64 * 1024);
  });
});

describe("redirect_uri enforcement (DCR, CIMD, authorize)", () => {
  let env: TestEnv;
  const cimdUrl = "https://app.example.com/client.json";
  before(async () => {
    env = await startTestServer({
      cimd: {
        [cimdUrl]: { client_id: cimdUrl, client_name: "CIMD App", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
        "https://bad.example.com/c.json": { client_id: "https://bad.example.com/c.json", redirect_uris: ["https://evil.example/cb"] },
        "https://mismatch.example.com/c.json": { client_id: "https://other.example.com/c.json", redirect_uris: [REDIRECT] },
      },
    });
  });
  after(() => env.cleanup());

  it("DCR rejects disallowed redirect_uris", async () => {
    for (const uri of ["https://evil.example/cb", "http://localhost:1/other", "https://claude.ai/api/mcp/auth_callback/../x"]) {
      const r = await fetch(`${env.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [uri] }) });
      assert.equal(r.status, 400, uri);
      assert.equal(((await r.json()) as any).error, "invalid_redirect_uri");
    }
    const mixed = await fetch(`${env.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT, "https://evil.example/cb"] }) });
    assert.equal(mixed.status, 400);
    const none = await fetch(`${env.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(none.status, 400);
  });

  it("DCR accepts allowed URIs", async () => {
    for (const uri of ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback", "http://127.0.0.1:9999/callback"]) {
      assert.ok(await register(env.base, uri));
    }
  });

  it("DCR and sign-in accept the redirect URIs of ChatGPT, Gemini and the Gemini CLI", async () => {
    const uris = [
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://chatgpt.com/connector/oauth/6mt_L_yi2KyC",
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-example",
      "http://localhost:7777/oauth/callback",
    ];
    // Register the six relay URIs that Google lists for connected apps together.
    const gemini = ["r", "a"].flatMap((k) =>
      ["", "-sandbox", "-test"].map((e) => `https://oauth-redirect${e}.googleusercontent.com/${k}/abc`));
    const reg = await fetch(`${env.base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Gemini", redirect_uris: gemini }),
    });
    assert.equal(reg.status, 201);
    for (const uri of uris) {
      const id = await register(env.base, uri);
      const a = await authorize(env, id, { challenge: pkce().challenge, redirect: uri, state: "s1" });
      assert.equal(a.status, 302, uri);
      const loc = new URL(a.location!);
      assert.equal(`${loc.origin}${loc.pathname}`, uri);
      assert.ok(a.code, uri);
      assert.equal(loc.searchParams.get("state"), "s1");
      assert.equal(loc.searchParams.get("iss"), env.base);
    }
  });

  it("DCR and sign-in accept the two redirect URIs that Grok Build registers together", async () => {
    const uris = ["http://localhost:8787/callback", "https://www.cursor.com/agents/mcp/oauth/callback"];
    const reg = await fetch(`${env.base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Grok Build", redirect_uris: uris }),
    });
    assert.equal(reg.status, 201);
    const id = ((await reg.json()) as any).client_id;
    for (const uri of uris) {
      const a = await authorize(env, id, { challenge: pkce().challenge, redirect: uri, state: "s1" });
      assert.equal(a.status, 302, uri);
      const loc = new URL(a.location!);
      assert.equal(`${loc.origin}${loc.pathname}`, uri);
      assert.ok(a.code, uri);
    }
  });

  it("CIMD client works and is fetched through the injected fetcher", async () => {
    const { challenge } = pkce();
    const a = await authorize(env, cimdUrl, { challenge });
    assert.ok(a.code);
    assert.ok(env.fetched.includes(cimdUrl));
    assert.ok(env.m.ctx.registry.get(cimdUrl));
  });

  it("CIMD rejects disallowed redirect_uris and mismatched client_id", async () => {
    const { challenge } = pkce();
    for (const id of ["https://bad.example.com/c.json", "https://mismatch.example.com/c.json", "https://unknown.example.com/c.json", "https://app.example.com/"]) {
      const a = await authorize(env, id, { challenge });
      assert.equal(a.status, 400, id);
      assert.match(a.html!, /Invalid client/);
      assert.equal(a.code, undefined);
    }
  });

  it("authorize rejects a redirect_uri that is not registered or not allowed, without redirecting", async () => {
    const id = await register(env.base);
    const { challenge } = pkce();
    for (const redirect of ["http://localhost:6274/other", "https://evil.example/cb", "http://localhost:7777/callback"]) {
      const a = await authorize(env, id, { challenge, redirect: redirect.endsWith("7777/callback") ? redirect : redirect });
      if (redirect === "http://localhost:7777/callback") {
        // Allowed by the allowlist but not registered for this client: must still be refused.
        assert.equal(a.status, 400);
      } else assert.equal(a.status, 400, redirect);
      assert.equal(a.location, undefined);
    }
  });
});

describe("PKCE and resource", () => {
  let env: TestEnv;
  before(async () => void (env = await startTestServer()));
  after(() => env.cleanup());

  it("rejects plain, missing and malformed code_challenge", async () => {
    const id = await register(env.base);
    const { challenge } = pkce();
    const plain = await authorize(env, id, { challenge, method: "plain" });
    assert.equal(plain.status, 302);
    assert.equal(new URL(plain.location!).searchParams.get("error"), "invalid_request");
    const missing = await authorize(env, id, { challenge: "" });
    assert.equal(missing.status, 302);
    assert.equal(new URL(missing.location!).searchParams.get("error"), "invalid_request");
    const bad = await authorize(env, id, { challenge: "short" });
    assert.equal(new URL(bad.location!).searchParams.get("error"), "invalid_request");
  });

  it("rejects a missing or mismatched resource with invalid_target", async () => {
    const id = await register(env.base);
    const { challenge } = pkce();
    const none = await authorize(env, id, { challenge, resource: null });
    assert.equal(new URL(none.location!).searchParams.get("error"), "invalid_target");
    const wrong = await authorize(env, id, { challenge, resource: "https://other.example/mcp" });
    assert.equal(new URL(wrong.location!).searchParams.get("error"), "invalid_target");
    const prefix = await authorize(env, id, { challenge, resource: `${env.base}/mcp/` });
    assert.equal(new URL(prefix.location!).searchParams.get("error"), "invalid_target");
  });

  it("token endpoint: PKCE mismatch, missing verifier, resource problems", async () => {
    const id = await register(env.base);
    const good = pkce();
    const base = { grant_type: "authorization_code", client_id: id, redirect_uri: REDIRECT, resource: `${env.base}/mcp` };

    let a = await authorize(env, id, { challenge: good.challenge });
    let t = await tokenRequest(env.base, { ...base, code: a.code!, code_verifier: pkce().verifier });
    assert.equal(t.status, 400);
    assert.equal(t.body.error, "invalid_grant");

    a = await authorize(env, id, { challenge: good.challenge });
    t = await tokenRequest(env.base, { ...base, code: a.code! });
    assert.equal(t.status, 400);
    assert.equal(t.body.error, "invalid_request");

    a = await authorize(env, id, { challenge: good.challenge });
    t = await tokenRequest(env.base, { ...base, code: a.code!, code_verifier: good.verifier, resource: "https://other.example/mcp" });
    assert.equal(t.body.error, "invalid_target");

    const { resource: _omit, ...noRes } = base;
    t = await tokenRequest(env.base, { ...noRes, code: a.code!, code_verifier: good.verifier });
    assert.equal(t.body.error, "invalid_target");

    // The same code with correct values works once, then is refused.
    a = await authorize(env, id, { challenge: good.challenge });
    t = await tokenRequest(env.base, { ...base, code: a.code!, code_verifier: good.verifier });
    assert.equal(t.status, 200);
    assert.equal(t.headers.get("cache-control"), "no-store");
    assert.equal(t.body.token_type, "Bearer");
    assert.equal(t.body.expires_in, 1800);
    const again = await tokenRequest(env.base, { ...base, code: a.code!, code_verifier: good.verifier });
    assert.equal(again.body.error, "invalid_grant");
  });

  it("authorization codes expire after 60 seconds and require matching client and redirect_uri", async () => {
    const id = await register(env.base);
    const other = await register(env.base);
    const p = pkce();
    const base = { grant_type: "authorization_code", redirect_uri: REDIRECT, resource: `${env.base}/mcp`, code_verifier: p.verifier };
    let a = await authorize(env, id, { challenge: p.challenge });
    env.clock.t += 61_000;
    let t = await tokenRequest(env.base, { ...base, client_id: id, code: a.code! });
    assert.equal(t.body.error, "invalid_grant");
    a = await authorize(env, id, { challenge: p.challenge });
    t = await tokenRequest(env.base, { ...base, client_id: other, code: a.code! });
    assert.equal(t.body.error, "invalid_grant");
    a = await authorize(env, id, { challenge: p.challenge });
    t = await tokenRequest(env.base, { ...base, client_id: id, redirect_uri: "http://localhost:1/callback", code: a.code! });
    assert.equal(t.body.error, "invalid_grant");
  });

  it("access tokens expire after 30 minutes; refresh tokens last 30 days", async () => {
    const tk = await fullLogin(env);
    const call = () => fetch(`${env.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${tk.access_token}` }, body: "{}" });
    assert.notEqual((await call()).status, 401);
    env.clock.t += 31 * 60_000;
    assert.equal((await call()).status, 401);
    const ok = await tokenRequest(env.base, { grant_type: "refresh_token", refresh_token: tk.refresh_token, client_id: tk.clientId, resource: `${env.base}/mcp` });
    assert.equal(ok.status, 200);
    env.clock.t += 31 * 24 * 3600_000;
    const old = await tokenRequest(env.base, { grant_type: "refresh_token", refresh_token: ok.body.refresh_token, client_id: tk.clientId, resource: `${env.base}/mcp` });
    assert.equal(old.body.error, "invalid_grant");
  });

  it("stores only SHA-256 hashes of tokens", async () => {
    const tk = await fullLogin(env);
    const rows = env.m.ctx.db.prepare("SELECT hash FROM tokens").all() as Array<{ hash: string }>;
    assert.ok(rows.length >= 2);
    for (const r of rows) {
      assert.match(r.hash, /^[0-9a-f]{64}$/);
      assert.notEqual(r.hash, tk.access_token);
      assert.notEqual(r.hash, tk.refresh_token);
    }
    assert.ok(Buffer.from(tk.access_token, "base64url").length >= 32);
  });
});

describe("refresh rotation and reuse detection", () => {
  let env: TestEnv;
  before(async () => void (env = await startTestServer()));
  after(() => env.cleanup());

  it("rotates and revokes the whole family when an old refresh token is reused", async () => {
    const tk = await fullLogin(env);
    const params = (rt: string) => ({ grant_type: "refresh_token", refresh_token: rt, client_id: tk.clientId, resource: `${env.base}/mcp` });
    const r1 = await tokenRequest(env.base, params(tk.refresh_token));
    assert.equal(r1.status, 200);
    assert.notEqual(r1.body.refresh_token, tk.refresh_token);
    const r2 = await tokenRequest(env.base, params(r1.body.refresh_token));
    assert.equal(r2.status, 200);
    // Reuse of the first token: family is revoked.
    const reuse = await tokenRequest(env.base, params(tk.refresh_token));
    assert.equal(reuse.status, 400);
    assert.equal(reuse.body.error, "invalid_grant");
    const latest = await tokenRequest(env.base, params(r2.body.refresh_token));
    assert.equal(latest.status, 400);
    const mcp = (t: string) => fetch(`${env.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${t}` }, body: "{}" });
    assert.equal((await mcp(r2.body.access_token)).status, 401);
    assert.equal((await mcp(r1.body.access_token)).status, 401);
  });

  it("keeps the refresh token of a Gemini client, restarts its lifetime and still honors revocation", async () => {
    const redirect = "https://oauth-redirect.googleusercontent.com/r/abc";
    const resource = `${env.base}/mcp`;
    const login = async () => {
      const id = await register(env.base, redirect, "Gemini");
      const { verifier, challenge } = pkce();
      const a = await authorize(env, id, { challenge, redirect });
      const t = await tokenRequest(env.base, {
        grant_type: "authorization_code",
        code: a.code!,
        code_verifier: verifier,
        client_id: id,
        redirect_uri: redirect,
        resource,
      });
      assert.equal(t.status, 200);
      return { clientId: id, refreshToken: t.body.refresh_token as string };
    };
    const refresh = (l: { clientId: string; refreshToken: string }) =>
      tokenRequest(env.base, {
        grant_type: "refresh_token",
        refresh_token: l.refreshToken,
        client_id: l.clientId,
        resource,
      });
    const mcp = (t: string) =>
      fetch(`${env.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${t}` }, body: "{}" });
    const first = await login();
    // Three refreshes 20 days apart: the token outlives its original 30 days because each use restarts the lifetime.
    for (let i = 0; i < 3; i++) {
      env.clock.t += 20 * 24 * 3600_000;
      const r = await refresh(first);
      assert.equal(r.status, 200);
      assert.equal(r.body.refresh_token, first.refreshToken);
      assert.notEqual((await mcp(r.body.access_token)).status, 401);
    }
    const count = env.m.ctx.db
      .prepare("SELECT COUNT(*) AS n FROM tokens WHERE kind = 'refresh' AND client_id = ?")
      .get(first.clientId) as { n: number };
    assert.equal(count.n, 1);
    const revoke = await fetch(`${env.base}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: first.refreshToken, client_id: first.clientId }),
    });
    assert.equal(revoke.status, 200);
    assert.equal((await refresh(first)).body.error, "invalid_grant");
    // An unused token still expires after 30 days.
    const second = await login();
    env.clock.t += 31 * 24 * 3600_000;
    assert.equal((await refresh(second)).body.error, "invalid_grant");
  });

  it("refresh requires resource and a matching client", async () => {
    const tk = await fullLogin(env);
    const noRes = await tokenRequest(env.base, { grant_type: "refresh_token", refresh_token: tk.refresh_token, client_id: tk.clientId });
    assert.equal(noRes.body.error, "invalid_target");
    const otherClient = await register(env.base);
    const wrong = await tokenRequest(env.base, { grant_type: "refresh_token", refresh_token: tk.refresh_token, client_id: otherClient, resource: `${env.base}/mcp` });
    assert.equal(wrong.body.error, "invalid_grant");
  });

  it("revocation endpoint revokes a refresh token family", async () => {
    const tk = await fullLogin(env);
    const r = await fetch(`${env.base}/oauth/revoke`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: tk.refresh_token, client_id: tk.clientId }) });
    assert.equal(r.status, 200);
    const mcp = await fetch(`${env.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${tk.access_token}` }, body: "{}" });
    assert.equal(mcp.status, 401);
  });
});

describe("passphrase, CSRF, headers and lockout", () => {
  let env: TestEnv;
  before(async () => void (env = await startTestServer()));
  after(() => env.cleanup());

  it("sends the specified security headers and an authorize page without external resources", async () => {
    const id = await register(env.base);
    const { challenge } = pkce();
    const q = new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", resource: `${env.base}/mcp` });
    const r = await fetch(`${env.base}/oauth/authorize?${q}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-security-policy"), "default-src 'none'; style-src 'self'; form-action 'self' http://localhost:6274; frame-ancestors 'none'");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("referrer-policy"), "same-origin");
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(r.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
    assert.equal(r.headers.get("strict-transport-security"), "max-age=31536000");
    const html = await r.text();
    assert.match(html, /<title>Michelle<\/title>/);
    assert.match(html, /Test Client/);
    assert.match(html, /localhost:6274/);
    assert.ok(!/<script|style=/.test(html));
    const css = await fetch(`${env.base}/static/authorize.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type")!, /text\/css/);
  });

  it("rejects POST without a valid CSRF token", async () => {
    const id = await register(env.base);
    const { challenge } = pkce();
    const body = new URLSearchParams({ client_id: id, redirect_uri: REDIRECT, code_challenge: challenge, resource: `${env.base}/mcp`, passphrase: PASSPHRASE, csrf: "x", decision: "approve" });
    const r1 = await fetch(`${env.base}/oauth/authorize`, { method: "POST", body, redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: new URL(env.base).origin } });
    assert.equal(r1.status, 403);
    assert.match(await r1.text(), /CSRF/);
    const r2 = await fetch(`${env.base}/oauth/authorize`, { method: "POST", body, redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: new URL(env.base).origin, Cookie: "michelle_csrf=y" } });
    assert.equal(r2.status, 403);
  });

  it("deny returns access_denied", async () => {
    const id = await register(env.base);
    const { challenge } = pkce();
    const q = new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", resource: `${env.base}/mcp` });
    const get = await fetch(`${env.base}/oauth/authorize?${q}`);
    const html = await get.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
    const r = await fetch(`${env.base}/oauth/authorize`, {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: new URL(env.base).origin, Cookie: `michelle_csrf=${csrf}` },
      body: new URLSearchParams({ client_id: id, redirect_uri: REDIRECT, code_challenge: challenge, resource: `${env.base}/mcp`, csrf, decision: "deny", state: "s" }),
    });
    assert.equal(r.status, 302);
    assert.equal(new URL(r.headers.get("location")!).searchParams.get("error"), "access_denied");
  });

  it("rejects a wrong passphrase, locks the client after 5 failures, and unlock clears it", async () => {
    const id = await register(env.base);
    const { challenge } = pkce();
    for (let i = 0; i < 5; i++) {
      const a = await authorize(env, id, { challenge, passphrase: "wrong wrong wrong" });
      assert.equal(a.status, 401, `attempt ${i}`);
      assert.equal(a.code, undefined);
    }
    // Even the correct passphrase is refused while locked.
    const locked = await authorize(env, id, { challenge });
    assert.equal(locked.status, 429);
    assert.equal(locked.code, undefined);
    // Another client is not affected by the client lock.
    const id2 = await register(env.base);
    const ok = await authorize(env, id2, { challenge });
    assert.ok(ok.code);
    // The lock expires after 15 minutes.
    env.clock.t += 16 * 60_000;
    const later = await authorize(env, id, { challenge });
    assert.ok(later.code);
  });

  it("locks everything after 10 failures in 15 minutes until unlock", async () => {
    env.m.ctx.lockout.unlock();
    const { challenge } = pkce();
    for (let i = 0; i < 10; i++) {
      const id = await register(env.base);
      const a = await authorize(env, id, { challenge, passphrase: "nope nope nope" });
      assert.equal(a.status, 401);
    }
    const id = await register(env.base);
    const a = await authorize(env, id, { challenge });
    assert.equal(a.status, 429);
    assert.match(a.html!, /michelle unlock/);
    env.clock.t += 48 * 3600_000;
    assert.equal((await authorize(env, id, { challenge })).status, 429, "global lock persists until unlock");
    env.m.ctx.lockout.unlock();
    assert.ok((await authorize(env, id, { challenge })).code);
  });

  it("locks everything after 20 failures in 24 hours", async () => {
    env.m.ctx.lockout.unlock();
    const { challenge } = pkce();
    for (let i = 0; i < 19; i++) {
      const id = await register(env.base);
      await authorize(env, id, { challenge, passphrase: "nope nope nope" });
      env.clock.t += 20 * 60_000; // spaced out so only the 24 h rule can trigger
    }
    assert.equal(env.m.ctx.lockout.isGloballyLocked(), false);
    const id = await register(env.base);
    await authorize(env, id, { challenge, passphrase: "nope nope nope" });
    assert.equal(env.m.ctx.lockout.isGloballyLocked(), true);
    env.m.ctx.lockout.unlock();
  });
});

describe("pruning of expired codes and tokens", () => {
  it("removes expired and used rows but keeps rows that reuse detection still needs", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "michelle-prune-"));
    const db = openDb(resolveDirs({ MICHELLE_HOME: home } as any));
    try {
      const clock = { t: 1_000_000_000_000 };
      const store = new TokenStore(db, () => clock.t);
      const code = store.createCode({ clientId: "c", redirectUri: "r", codeChallenge: "x", resource: "res", scope: "michelle" });
      assert.equal(store.consumeCode(code).ok, true);
      const first = store.issue({ clientId: "c", familyId: "f", resource: "res", scope: "michelle" });
      const second = store.rotate(first.refresh_token, "c", "res");
      assert.equal(second.ok, true);
      const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as any).n as number;
      // Within lifetime: the used refresh token and the used code remain, so that reuse still revokes the family.
      clock.t += 11 * 60_000;
      store.issue({ clientId: "c", familyId: "g", resource: "res", scope: "michelle" });
      assert.equal(count("codes"), 0, "used code is gone after it expired");
      assert.equal(store.rotate(first.refresh_token, "c", "res").ok, false);
      assert.equal(count("tokens"), 6);
      // A month later, expired used or revoked rows are removed; an expired but unused row is kept for a week.
      clock.t += 31 * 24 * 3600_000;
      store.issue({ clientId: "c", familyId: "h", resource: "res", scope: "michelle" });
      assert.equal(count("tokens"), 3);
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("concurrent passphrase attempts", () => {
  it("enforces the client limit when wrong passphrases are posted in parallel", async () => {
    const env = await startTestServer();
    try {
      const id = await register(env.base);
      const { challenge } = pkce();
      const q = new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", resource: `${env.base}/mcp` });
      const html = await (await fetch(`${env.base}/oauth/authorize?${q}`)).text();
      const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
      const post = async () => {
        const r = await fetch(`${env.base}/oauth/authorize`, {
          method: "POST", redirect: "manual",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: new URL(env.base).origin, Cookie: `michelle_csrf=${csrf}` },
          body: new URLSearchParams({ client_id: id, redirect_uri: REDIRECT, code_challenge: challenge, resource: `${env.base}/mcp`, csrf, passphrase: "wrong wrong wrong", decision: "approve" }),
        });
        return r.status;
      };
      const statuses = await Promise.all(Array.from({ length: 20 }, post));
      assert.equal(statuses.filter((s) => s === 401).length, 5);
      assert.equal(statuses.filter((s) => s === 429).length, 15);
    } finally {
      await env.cleanup();
    }
  });
});

describe("Mutex", () => {
  it("runs tasks one at a time in order", async () => {
    const m = new Mutex();
    const events: string[] = [];
    const task = (name: string, ms: number) => m.run(async () => {
      events.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, ms));
      events.push(`end ${name}`);
      return name;
    });
    const out = await Promise.all([task("a", 20), task("b", 1), task("c", 1)]);
    assert.deepEqual(out, ["a", "b", "c"]);
    assert.deepEqual(events, ["start a", "end a", "start b", "end b", "start c", "end c"]);
  });

  it("releases the lock when a task throws", async () => {
    const m = new Mutex();
    await assert.rejects(m.run(async () => { throw new Error("boom"); }), /boom/);
    assert.equal(await m.run(async () => "next"), "next");
  });
});

describe("per-IP limits (trustForwardedFor)", () => {
  async function failFrom(env: TestEnv, ip: string, n: number) {
    const { challenge } = pkce();
    let last = 0;
    for (let i = 0; i < n; i++) {
      const id = await register(env.base);
      const q = new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", resource: `${env.base}/mcp` });
      const html = await (await fetch(`${env.base}/oauth/authorize?${q}`)).text();
      const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
      const r = await fetch(`${env.base}/oauth/authorize`, {
        method: "POST", redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: new URL(env.base).origin, Cookie: `michelle_csrf=${csrf}`, "X-Forwarded-For": ip },
        body: new URLSearchParams({ client_id: id, redirect_uri: REDIRECT, code_challenge: challenge, resource: `${env.base}/mcp`, csrf, passphrase: "wrong wrong wrong", decision: "approve" }),
      });
      last = r.status;
    }
    return last;
  }

  it("ignores X-Forwarded-For by default", async () => {
    const env = await startTestServer();
    try {
      env.m.ctx.lockout.unlock();
      assert.equal(await failFrom(env, "203.0.113.9", 5), 401);
      assert.equal(await failFrom(env, "203.0.113.9", 1), 401);
    } finally {
      await env.cleanup();
    }
  });

  it("limits by IP when enabled", async () => {
    const env = await startTestServer({ trustForwardedFor: true });
    try {
      assert.equal(await failFrom(env, "203.0.113.9", 5), 401);
      assert.equal(await failFrom(env, "203.0.113.9", 1), 429);
      assert.equal(await failFrom(env, "203.0.113.77", 1), 401, "other IPs are unaffected");
    } finally {
      await env.cleanup();
    }
  });
});

describe("unset passphrase", () => {
  it("refuses authorization until a passphrase is set", async () => {
    const env = await startTestServer({ setPass: false });
    try {
      const id = await register(env.base);
      const { challenge } = pkce();
      const a = await authorize(env, id, { challenge });
      assert.equal(a.status, 503);
    } finally {
      await env.cleanup();
    }
  });
});

describe("sign-in form Origin", () => {
  it("accepts the form POST only from Michelle's own origin and logs rejections", async () => {
    const logs: string[] = [];
    const env = await startTestServer({ log: (m) => void logs.push(m) });
    try {
      const id = await register(env.base);
      // A browser sends Origin: null when the page's Referrer-Policy is no-referrer; that was the Inspector failure.
      for (const origin of ["null", "http://localhost:6274", "http://127.0.0.1:6274", "https://claude.ai", null]) {
        const r = await authorize(env, id, { challenge: pkce().challenge, origin });
        assert.equal(r.status, 403, String(origin));
        assert.match(r.html ?? "", /Origin not allowed/);
      }
      assert.ok(logs.some((l) => l.includes('rejected sign-in form POST: Origin "null"')), logs.join("\n"));
      assert.ok(logs.some((l) => l.includes("rejected sign-in form POST: Origin null")), logs.join("\n"));
      const ok = await authorize(env, id, { challenge: pkce().challenge });
      assert.equal(ok.status, 302);
      assert.ok(ok.code);
    } finally {
      await env.cleanup();
    }
  });

  it("serves the sign-in page with a Referrer-Policy under which browsers send the real Origin", async () => {
    const env = await startTestServer();
    try {
      const id = await register(env.base);
      const q = new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: "S256", resource: `${env.base}/mcp` });
      const r = await fetch(`${env.base}/oauth/authorize?${q}`);
      assert.equal(r.status, 200);
      assert.notEqual(r.headers.get("referrer-policy"), "no-referrer");
      assert.equal(r.headers.get("referrer-policy"), "same-origin");
    } finally {
      await env.cleanup();
    }
  });

  it("also accepts the public URL's origin when one is configured", async () => {
    const config = defaultConfig();
    config.port = 0;
    config.publicUrl = "https://mac.example.ts.net";
    const env = await startTestServer({ config });
    try {
      const port = (env.m.http.address() as AddressInfo).port;
      const local = { base: `http://127.0.0.1:${port}` };
      const resource = "https://mac.example.ts.net/mcp";
      const id = await register(local.base);
      for (const origin of ["https://mac.example.ts.net", local.base]) {
        const r = await authorize(local, id, { challenge: pkce().challenge, resource, origin });
        assert.equal(r.status, 302, origin);
      }
      const bad = await authorize(local, id, { challenge: pkce().challenge, resource, origin: "https://other.example.ts.net" });
      assert.equal(bad.status, 403);
    } finally {
      await env.cleanup();
    }
  });
});

describe("sign-in form CSP form-action", () => {
  // Chromium enforces form-action on the redirect after the POST; with only 'self' the
  // browser stayed on the sign-in page although the server had answered 302 with a code.
  it("allows the redirect_uri origin, and both Claude origins for Claude callbacks", () => {
    const fa = (u: string) => /form-action ([^;]+);/.exec(signInFormCsp(u))![1];
    assert.equal(fa("http://127.0.0.1:6274/callback"), "'self' http://127.0.0.1:6274");
    assert.equal(fa("http://localhost:6274/callback"), "'self' http://localhost:6274");
    assert.equal(fa("https://claude.ai/api/mcp/auth_callback"), "'self' https://claude.ai https://claude.com");
    assert.equal(fa("https://claude.com/api/mcp/auth_callback"), "'self' https://claude.ai https://claude.com");
  });

  it("sends that CSP on the rendered form, including the re-rendered form after a wrong passphrase", async () => {
    const env = await startTestServer();
    try {
      const claude = await register(env.base, "https://claude.ai/api/mcp/auth_callback");
      const q = new URLSearchParams({ response_type: "code", client_id: claude, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: pkce().challenge, code_challenge_method: "S256", resource: `${env.base}/mcp` });
      const r = await fetch(`${env.base}/oauth/authorize?${q}`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-security-policy")!, /form-action 'self' https:\/\/claude\.ai https:\/\/claude\.com;/);

      const id = await register(env.base);
      const bad = await authorize(env, id, { challenge: pkce().challenge, passphrase: "wrong wrong wrong" });
      assert.equal(bad.status, 401);
      assert.match(bad.headers.get("content-security-policy")!, /form-action 'self' http:\/\/localhost:6274;/);
    } finally {
      await env.cleanup();
    }
  });
});
