import { createHash, createPrivateKey, randomBytes, sign, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AppConfig } from "../config.js";

export const FUTU_OPENAPI_BASE_URL = "https://webapi.futunn.com";

export type FutuOpenApiSignAlg = "Ed25519" | "RSA-SHA256";

export interface FutuOpenApiCredentials {
  appKey: string;
  privateKeyPem: string;
  signAlg: FutuOpenApiSignAlg;
}

export interface FutuOpenApiRequestOptions {
  fetchImpl?: typeof fetch;
  nowMs?: number;
  nonce?: string;
  credentials?: FutuOpenApiCredentials;
}

interface FutuOpenApiEnvelope {
  ret_code?: number;
  ret_msg?: string;
  code?: number;
  message?: string;
  data?: unknown;
  error?: { code?: string; message?: string };
}

let cachedServerTime: { localAt: number; serverMs: number } | undefined;

export function isFutuOpenApiConfigured(config: Pick<AppConfig, "futuOpenApiAppKey" | "futuOpenApiPrivateKey" | "futuOpenApiPrivateKeyPath">): boolean {
  return Boolean(config.futuOpenApiAppKey && (config.futuOpenApiPrivateKey || config.futuOpenApiPrivateKeyPath));
}

export function buildFutuOpenApiSignaturePayload(input: {
  timestampMs: number | string;
  method: string;
  path: string;
  queryString: string;
  body?: string | Buffer;
}): string {
  const body = input.body ?? "";
  const bodyPart = body.length === 0
    ? ""
    : createHash("sha256").update(body).digest("hex");
  return [
    String(input.timestampMs),
    input.method.toUpperCase(),
    input.path,
    input.queryString,
    bodyPart,
  ].join("\n");
}

export function signFutuOpenApiPayload(
  payload: string,
  privateKeyPem: string,
  signAlg: FutuOpenApiSignAlg,
): string {
  const key = loadPrivateKey(privateKeyPem);
  const signature = signAlg === "Ed25519"
    ? sign(null, Buffer.from(payload, "utf8"), key)
    : sign("sha256", Buffer.from(payload, "utf8"), key);
  return signature.toString("base64");
}

export async function loadFutuOpenApiCredentials(
  config: Pick<AppConfig, "futuOpenApiAppKey" | "futuOpenApiPrivateKey" | "futuOpenApiPrivateKeyPath" | "futuOpenApiSignAlg">,
): Promise<FutuOpenApiCredentials> {
  const appKey = config.futuOpenApiAppKey?.trim();
  if (!appKey) {
    throw new Error("未配置 FUTU_OPENAPI_APP_KEY。请在 Livermore 设置或本地 .env 中填写富途 OpenAPI AppKey。");
  }
  const privateKeyPem = await readPrivateKeyPem(config);
  return {
    appKey,
    privateKeyPem,
    signAlg: config.futuOpenApiSignAlg,
  };
}

export async function futuOpenApiGet<T>(
  config: AppConfig,
  path: string,
  query: Record<string, string> = {},
  options: FutuOpenApiRequestOptions = {},
): Promise<T> {
  const credentials = options.credentials ?? await loadFutuOpenApiCredentials(config);
  const fetchImpl = options.fetchImpl ?? fetch;
  const queryString = buildQueryString(query);
  const timestampMs = options.nowMs ?? await resolveTimestampMs(fetchImpl);
  const nonce = options.nonce ?? randomBytes(16).toString("hex");
  const payload = buildFutuOpenApiSignaturePayload({
    timestampMs,
    method: "GET",
    path,
    queryString,
  });
  const url = `${FUTU_OPENAPI_BASE_URL}${path}${queryString ? `?${queryString}` : ""}`;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      "X-Api-Key": credentials.appKey,
      "X-Timestamp": String(timestampMs),
      "X-Nonce": nonce,
      Authorization: signFutuOpenApiPayload(payload, credentials.privateKeyPem, credentials.signAlg),
    },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let envelope: FutuOpenApiEnvelope;
  try {
    envelope = JSON.parse(text) as FutuOpenApiEnvelope;
  } catch {
    throw new Error(`富途 OpenAPI 返回了无法解析的响应（HTTP ${response.status}）。`);
  }
  const retCode = envelope.ret_code ?? envelope.code;
  if (!response.ok || (retCode !== undefined && retCode !== 0)) {
    const detail = envelope.ret_msg || envelope.message || envelope.error?.message || text.slice(0, 200);
    throw new Error(`富途 OpenAPI 请求失败（HTTP ${response.status}${retCode === undefined ? "" : `, code ${retCode}`}）：${detail}`);
  }
  return envelope.data as T;
}

export function resetFutuOpenApiServerTimeCache(): void {
  cachedServerTime = undefined;
}

function buildQueryString(query: Record<string, string>): string {
  return Object.entries(query)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
}

async function readPrivateKeyPem(
  config: Pick<AppConfig, "futuOpenApiPrivateKey" | "futuOpenApiPrivateKeyPath">,
): Promise<string> {
  if (config.futuOpenApiPrivateKeyPath) {
    const pem = (await readFile(config.futuOpenApiPrivateKeyPath, "utf8")).trim();
    if (!pem) throw new Error("FUTU_OPENAPI_PRIVATE_KEY_PATH 指向的私钥文件为空。");
    return pem;
  }
  const pem = config.futuOpenApiPrivateKey?.replaceAll("\\n", "\n").trim();
  if (!pem) {
    throw new Error("未配置 OpenAPI 私钥。请在 Livermore 设置中选择私钥文件，或在本地 .env 填写 FUTU_OPENAPI_PRIVATE_KEY_PATH。");
  }
  return pem;
}

function loadPrivateKey(privateKeyPem: string): KeyObject {
  try {
    return createPrivateKey(privateKeyPem);
  } catch {
    throw new Error("富途 OpenAPI 私钥无法解析。请确认 PEM 内容或文件路径，以及签名算法是否匹配。");
  }
}

async function resolveTimestampMs(fetchImpl: typeof fetch): Promise<number> {
  const localNow = Date.now();
  if (cachedServerTime && localNow - cachedServerTime.localAt < 30_000) {
    return cachedServerTime.serverMs + (localNow - cachedServerTime.localAt);
  }
  try {
    const response = await fetchImpl(`${FUTU_OPENAPI_BASE_URL}/api/v1.0/server-time`, {
      signal: AbortSignal.timeout(5_000),
    });
    const payload = await response.json() as { server_time_ms?: string | number };
    const serverMs = Number(payload.server_time_ms);
    if (Number.isFinite(serverMs) && serverMs > 0) {
      cachedServerTime = { localAt: Date.now(), serverMs };
      return serverMs;
    }
  } catch {
    // Fall back to the local clock when server time is unavailable.
  }
  return localNow;
}
