import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { classifyHost, isPublicRoutableHost } from "@better-auth/core/utils/host";
import { connect } from "cloudflare:sockets";

// NOT USED LIVE: CIMD is disabled in the live auth config because Cloudflare
// Workers cloudflare:sockets cannot connect to Cloudflare-proxied origins such
// as claude.ai. Claude falls back to Dynamic Client Registration with an exact
// redirect URI allowlist enforced in src/index.ts. Keep this file for a future
// safe CIMD transport (no plain fetch wrapper).

const DNS_OVER_HTTPS = "https://cloudflare-dns.com/dns-query";
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_ADDRESSES = 8;
const HEADER_DECODER = new TextDecoder("iso-8859-1");

type DnsJson = {
  Answer?: Array<{ type?: number; data?: string }>;
};

function abortError(signal: AbortSignal): Error {
  return Object.assign(new Error("metadata request aborted", { cause: signal.reason }), {
    name: "AbortError",
  });
}

/** Reject as soon as the caller's signal aborts, while still observing the original promise. */
function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      }
    );
  });
}

/**
 * One logical hostname resolution: both address families are fetched together,
 * and the returned list is what the socket may connect to. No later fetch can
 * re-resolve the hostname, which is what makes the pinned connection meaningful.
 */
async function resolveWithDoh(hostname: string, signal?: AbortSignal): Promise<string[]> {
  const payloads = await withAbort(
    Promise.all(
      (["A", "AAAA"] as const).map(async (type) => {
        const endpoint = new URL(DNS_OVER_HTTPS);
        endpoint.searchParams.set("name", hostname);
        endpoint.searchParams.set("type", type);
        const response = await fetch(endpoint, {
          headers: { accept: "application/dns-json" },
          signal,
        });
        if (!response.ok) {
          throw new TypeError(`metadata DNS lookup failed for ${type} (${response.status})`);
        }
        return (await response.json()) as DnsJson;
      })
    ),
    signal
  );

  const addresses = payloads
    .flatMap((payload) => payload.Answer ?? [])
    .filter((answer) => answer.type === 1 || answer.type === 28)
    .map((answer) => answer.data)
    .filter((value): value is string => typeof value === "string" && value.length > 0);

  return [...new Set(addresses)].slice(0, MAX_ADDRESSES);
}

function indexOfCrLf(bytes: Uint8Array, start: number): number {
  for (let index = start; index < bytes.length - 1; index += 1) {
    if (bytes[index] === 13 && bytes[index + 1] === 10) return index;
  }
  return -1;
}

/** Decode the chunked bodies that some static hosts use even with Connection: close. */
function decodeChunked(body: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset < body.length) {
    const lineEnd = indexOfCrLf(body, offset);
    if (lineEnd < 0) throw new TypeError("metadata response has an unterminated chunk header");
    const sizeLine = HEADER_DECODER.decode(body.subarray(offset, lineEnd)).split(";")[0]?.trim() ?? "";
    const size = Number.parseInt(sizeLine, 16);
    if (!Number.isFinite(size) || size < 0) {
      throw new TypeError("metadata response has an invalid chunk size");
    }
    offset = lineEnd + 2;
    if (size === 0) break;
    if (offset + size > body.length) {
      throw new TypeError("metadata response chunk exceeds the body");
    }
    chunks.push(body.subarray(offset, offset + size));
    offset += size + 2;
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const decoded = new Uint8Array(total);
  let written = 0;
  for (const chunk of chunks) {
    decoded.set(chunk, written);
    written += chunk.byteLength;
  }
  return decoded;
}

function parseResponse(raw: Uint8Array, method: string): Response {
  const text = HEADER_DECODER.decode(raw);
  const separator = text.indexOf("\r\n\r\n");
  if (separator < 0) throw new TypeError("metadata response has no header terminator");

  const lines = text.slice(0, separator).split("\r\n");
  const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(lines[0] ?? "");
  if (!statusMatch) throw new TypeError("metadata response has an invalid status line");
  const status = Number(statusMatch[1]);
  const statusText = statusMatch[2] ?? "";

  const headers = new Headers();
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }

  let body = raw.subarray(separator + 4);
  if (headers.get("transfer-encoding")?.toLowerCase().includes("chunked")) {
    body = decodeChunked(body);
  }
  headers.delete("transfer-encoding");
  headers.delete("connection");

  const bodyForbidden = method === "HEAD" || status === 204 || status === 205 || status === 304;
  // Copy into a plain ArrayBuffer so the body matches Workers' BodyInit type.
  const buffer = new ArrayBuffer(body.byteLength);
  new Uint8Array(buffer).set(body);
  return new Response(bodyForbidden ? null : buffer, { status, statusText, headers });
}

async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal) {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await withAbort(reader.read(), signal);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        throw new TypeError("metadata response is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let written = 0;
  for (const chunk of chunks) {
    result.set(chunk, written);
    written += chunk.byteLength;
  }
  return result;
}

/**
 * Workers transport for Client ID Metadata Documents.
 *
 * The hostname is resolved once through DNS-over-HTTPS, every answer is checked
 * as public-routable, and the TCP connection goes to a pinned answer. TLS is
 * upgraded with `expectedServerHostname` so SNI and certificate verification
 * stay bound to the original hostname; the HTTP Host header does too. Redirects
 * are returned, never followed.
 */
export const fetchWorkersClientMetadataResource: ClientMetadataResourceFetch = async (
  input,
  init
) => {
  const webRequest = new Request(input, init);
  const url = new URL(webRequest.url);
  if (url.protocol !== "https:") {
    throw new TypeError("CIMD Workers transport requires an HTTPS URL");
  }
  if (webRequest.method !== "GET" && webRequest.method !== "HEAD") {
    throw new TypeError("CIMD Workers transport supports only GET and HEAD");
  }
  const signal = webRequest.signal;
  signal.throwIfAborted();

  const literal = classifyHost(url.hostname);
  let addresses: string[];
  let expectedHostname: string | undefined;
  if (literal.literal !== "fqdn") {
    if (literal.kind !== "public") {
      throw new TypeError("metadata hostname must be a public-routable IP literal");
    }
    addresses = [literal.canonical];
  } else {
    addresses = await resolveWithDoh(url.hostname, signal);
    expectedHostname = url.hostname;
  }
  if (addresses.length === 0) throw new TypeError("metadata hostname returned no addresses");
  for (const address of addresses) {
    if (!isPublicRoutableHost(address)) {
      throw new TypeError("metadata hostname must resolve only to public-routable addresses");
    }
  }

  const headers = new Headers(webRequest.headers);
  headers.set("host", url.host);
  headers.set("connection", "close");
  headers.set("accept-encoding", "identity");
  let requestText = `${webRequest.method} ${url.pathname}${url.search} HTTP/1.1\r\n`;
  for (const [name, value] of headers) requestText += `${name}: ${value}\r\n`;
  requestText += "\r\n";

  // startTls() is the only Workers API that lets us keep the original hostname
  // as the TLS identity after connecting to a DNS-pinned IP address.
  const plainSocket = connect(
    { hostname: addresses[0]!, port: 443 },
    { secureTransport: "starttls", allowHalfOpen: false }
  );
  await withAbort(plainSocket.opened, signal);
  const secureSocket = plainSocket.startTls(
    expectedHostname ? { expectedServerHostname: expectedHostname } : undefined
  );
  await withAbort(secureSocket.opened, signal);

  try {
    const writer = secureSocket.writable.getWriter();
    try {
      await withAbort(writer.write(new TextEncoder().encode(requestText)), signal);
      await withAbort(writer.close(), signal);
    } finally {
      writer.releaseLock();
    }
    const raw = await readAll(secureSocket.readable.getReader(), signal);
    return parseResponse(raw, webRequest.method);
  } finally {
    await secureSocket.close().catch(() => undefined);
  }
};
