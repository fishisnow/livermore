import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildFutuOpenApiSignaturePayload,
  futuOpenApiGet,
  signFutuOpenApiPayload,
} from "../src/market/futu-openapi.js";
import type { AppConfig } from "../src/config.js";

describe("Futu OpenAPI request signing", () => {
  it("builds the documented five-line signature payload", () => {
    expect(buildFutuOpenApiSignaturePayload({
      timestampMs: 1782357937000,
      method: "get",
      path: "/api/v1.0/quote/trading-days",
      queryString: "market=HK&start=2025-12-22&end=2025-12-26",
    })).toBe("1782357937000\nGET\n/api/v1.0/quote/trading-days\nmarket=HK&start=2025-12-22&end=2025-12-26\n");
  });

  it("signs GET requests with AppKey headers and no Bearer prefix", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const config = {
      futuOpenApiAppKey: "app-key",
      futuOpenApiPrivateKey: privateKeyPem,
      futuOpenApiSignAlg: "Ed25519",
    } as AppConfig;

    const result = await futuOpenApiGet<{ ok: boolean }>(
      config,
      "/api/v1.0/quote/HK.00700/stock-connect/flow",
      {},
      {
        nowMs: 1782357937000,
        nonce: "nonce-1",
        fetchImpl: async (input, init) => {
          expect(String(input)).toBe("https://webapi.futunn.com/api/v1.0/quote/HK.00700/stock-connect/flow");
          const headers = new Headers(init?.headers);
          expect(headers.get("X-Api-Key")).toBe("app-key");
          expect(headers.get("X-Timestamp")).toBe("1782357937000");
          expect(headers.get("X-Nonce")).toBe("nonce-1");
          const authorization = headers.get("Authorization") ?? "";
          expect(authorization.startsWith("Bearer ")).toBe(false);
          const payload = buildFutuOpenApiSignaturePayload({
            timestampMs: 1782357937000,
            method: "GET",
            path: "/api/v1.0/quote/HK.00700/stock-connect/flow",
            queryString: "",
          });
          expect(verify(null, Buffer.from(payload), publicKey, Buffer.from(authorization, "base64"))).toBe(true);
          expect(signFutuOpenApiPayload(payload, privateKeyPem, "Ed25519")).toBe(authorization);
          return new Response(JSON.stringify({ ret_code: 0, ret_msg: "success", data: { ok: true } }), { status: 200 });
        },
      },
    );

    expect(result).toEqual({ ok: true });
  });
});
