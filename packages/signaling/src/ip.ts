import net from "node:net";

// Normalize IPv4-mapped IPv6 addresses (::ffff:1.2.3.4) and strip zone ids so
// rate-limit keys and CIDR checks treat the same client consistently.
export function normalizeIp(ip: string | undefined | null): string {
  if (!ip) return "unknown";
  let value = ip.trim();
  const zone = value.indexOf("%");
  if (zone !== -1) value = value.slice(0, zone);
  if (value.toLowerCase().startsWith("::ffff:")) value = value.slice(7);
  return value || "unknown";
}

function ipv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let result = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    result = (result << 8n) | BigInt(value);
  }
  return result;
}

function ipv6ToBigInt(ip: string): bigint | null {
  if (!net.isIPv6(ip)) return null;
  let text = ip;
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = ipv4ToBigInt(tail);
    if (v4 === null) return null;
    const hi = (v4 >> 16n) & 0xffffn;
    const lo = v4 & 0xffffn;
    text = `${text.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  let result = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    result = (result << 16n) | BigInt(parseInt(group, 16));
  }
  return result;
}

function ipToBigInt(ip: string): { value: bigint; bits: 32 | 128 } | null {
  const normalized = normalizeIp(ip);
  const v4 = ipv4ToBigInt(normalized);
  if (v4 !== null) return { value: v4, bits: 32 };
  const v6 = ipv6ToBigInt(normalized);
  if (v6 !== null) return { value: v6, bits: 128 };
  return null;
}

export function ipMatchesCidr(ip: string, cidr: string): boolean {
  const [range, prefixRaw] = cidr.trim().split("/");
  if (!range) return false;
  const prefix = prefixRaw === undefined ? null : Number(prefixRaw);
  const address = ipToBigInt(ip);
  const network = ipToBigInt(range);
  if (!address || !network) return false;
  if (prefix === null) return address.bits === network.bits && address.value === network.value;
  if (address.bits !== network.bits) return false;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > address.bits) return false;
  if (prefix === 0) return true;
  const shift = BigInt(address.bits - prefix);
  return address.value >> shift === network.value >> shift;
}

export function isTrustedProxy(ip: string, trustedProxies: string[]): boolean {
  const normalized = normalizeIp(ip);
  return trustedProxies.some((entry) => ipMatchesCidr(normalized, entry));
}

// Resolve the real client IP. X-Forwarded-For is only consulted when the direct
// peer is a configured trusted proxy, and hops are walked right-to-left so a
// client-supplied prefix cannot spoof the address.
export function resolveClientIp(
  remoteAddress: string | undefined,
  forwardedHeader: string | string[] | undefined,
  trustedProxies: string[],
): string {
  const remote = normalizeIp(remoteAddress);
  if (trustedProxies.length === 0 || !isTrustedProxy(remote, trustedProxies)) return remote;

  const raw = Array.isArray(forwardedHeader) ? forwardedHeader.join(",") : forwardedHeader;
  if (!raw) return remote;
  const hops = raw
    .split(",")
    .map((hop) => normalizeIp(hop))
    .filter((hop) => hop && hop !== "unknown");
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!isTrustedProxy(hops[i], trustedProxies)) return hops[i];
  }
  return hops[0] ?? remote;
}
