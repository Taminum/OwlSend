// Security regressions against a running API (R1 gate). Self-contained: signs
// up throwaway accounts so it works against an empty or seeded database.
//
// Run against an API started with:
//   PORT=8082 pnpm --filter @owlsend/api start
//   SEC_API=http://localhost:8082 node e2e/security.mjs
//
// Covers:
//  - x-pairing-secret is required for /pairing/:code/status (no secret / wrong
//    secret -> expired, no token, no cookie)
//  - login rate limit per email answers 429 with Retry-After
//  - self-send history is accepted and stored with counterpart null
//  - transfers to a non-contact or unknown recipient are rejected (400)
//  - internal service endpoints reject requests without the shared secret
const API = process.env.SEC_API || "http://localhost:8082";

let failures = 0;
const check = (n, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${extra ? " — " + extra : ""}`);
  if (!ok) failures++;
};

async function request(path, { method = "GET", body, cookie, headers = {} } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, body: data, headers: res.headers, setCookie: res.headers.getSetCookie?.() ?? [] };
}

const cookieFrom = (res) =>
  res.setCookie
    .map((c) => c.split(";")[0])
    .filter((kv) => kv.startsWith("token="))
    .join("; ");

async function signup(tag) {
  const email = `sec-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  const res = await request("/auth/signup", {
    method: "POST",
    body: { displayName: `Sec ${tag}`, email, password: "security-pass-1234" },
  });
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { id: res.body.user.id, email, cookie: cookieFrom(res) };
}

async function main() {
  // --- Pairing: x-pairing-secret is mandatory on status polling ---
  {
    const req = await request("/pairing/request", {
      method: "POST",
      body: { platform: "web", label: "security-check" },
    });
    check("pairing request returns code + claimSecret", req.status === 200 && Boolean(req.body?.code) && Boolean(req.body?.claimSecret));
    const code = req.body.code;
    const noSecret = await request(`/pairing/${code}/status`);
    check("status without x-pairing-secret reports expired", noSecret.body?.status === "expired", JSON.stringify(noSecret.body));
    check("status without secret sets no session cookie", noSecret.setCookie.length === 0);
    const wrongSecret = await request(`/pairing/${code}/status`, { headers: { "x-pairing-secret": "wrong-secret-value" } });
    check("status with wrong x-pairing-secret reports expired", wrongSecret.body?.status === "expired", JSON.stringify(wrongSecret.body));
    check("status with wrong secret sets no session cookie", wrongSecret.setCookie.length === 0);
    const withSecret = await request(`/pairing/${code}/status`, { headers: { "x-pairing-secret": req.body.claimSecret } });
    check("status with correct x-pairing-secret reveals pending", withSecret.body?.status === "pending", JSON.stringify(withSecret.body));
  }

  // --- Login rate limit (per email) ---
  {
    const email = `ratelimit-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
    let first429 = null;
    let attempts = 0;
    for (let i = 0; i < 12; i++) {
      attempts++;
      const res = await request("/auth/login", {
        method: "POST",
        body: { email, password: "definitely-wrong-password" },
      });
      if (res.status === 429) {
        first429 = res;
        break;
      }
      if (res.status !== 401) {
        check("unexpected login response before rate limit", false, `status ${res.status}`);
        break;
      }
    }
    check("login is rate limited after repeated failures", Boolean(first429), `attempt ${attempts}`);
    check("rate limit response carries Retry-After", Boolean(first429?.headers.get("retry-after")), first429?.headers.get("retry-after") ?? "missing");
    check("rate limit body is rate_limited", first429?.body?.error === "rate_limited", JSON.stringify(first429?.body));
  }

  // --- Self-send history + recipient authorization ---
  {
    const alice = await signup("alice");
    const bob = await signup("bob");

    const selfSend = await request("/transfers", {
      method: "POST",
      cookie: alice.cookie,
      body: {
        recipientUserId: alice.id,
        fileName: "self-send.bin",
        fileSize: 12345,
        status: "completed",
      },
    });
    check("self-send history accepted (201)", selfSend.status === 201, `${selfSend.status} ${JSON.stringify(selfSend.body)}`);
    check("self-send counterpart is null", selfSend.body?.transfer?.counterpart === null, JSON.stringify(selfSend.body?.transfer));
    const list = await request("/transfers", { cookie: alice.cookie });
    const row = (list.body?.transfers ?? []).find((t) => t.id === selfSend.body?.transfer?.id);
    check("self-send row listed with counterpart null", Boolean(row) && row.counterpart === null && row.direction === "sent");
    if (row) await request(`/transfers/${row.id}`, { method: "DELETE", cookie: alice.cookie });

    const nonContact = await request("/transfers", {
      method: "POST",
      cookie: alice.cookie,
      body: { recipientUserId: bob.id, fileName: "spam.bin", fileSize: 1, status: "completed" },
    });
    check("transfer to non-contact rejected with 400", nonContact.status === 400 && nonContact.body?.error === "invalid_recipient", `${nonContact.status} ${JSON.stringify(nonContact.body)}`);

    const unknown = await request("/transfers", {
      method: "POST",
      cookie: alice.cookie,
      body: { recipientUserId: "does-not-exist-user", fileName: "spam.bin", fileSize: 1, status: "completed" },
    });
    check("transfer to unknown recipient rejected with 400", unknown.status === 400 && unknown.body?.error === "invalid_recipient", `${unknown.status} ${JSON.stringify(unknown.body)}`);
  }

  // --- Internal endpoints require the shared secret ---
  {
    const noSecret = await request("/internal/session/check?userId=someone");
    check("internal endpoint rejects missing secret", noSecret.status === 403, String(noSecret.status));
    const wrongSecret = await request("/internal/session/check?userId=someone", {
      headers: { "x-internal-secret": "wrong-secret" },
    });
    check("internal endpoint rejects wrong secret", wrongSecret.status === 403, String(wrongSecret.status));
  }

  console.log(`\n${failures === 0 ? "ALL SECURITY REGRESSION TESTS PASSED" : failures + " FAILED"}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("TEST ERROR:", e);
  process.exit(1);
});
