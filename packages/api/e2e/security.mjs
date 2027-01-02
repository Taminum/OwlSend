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

    // --- Saved name: only the recipient may attach it, and the sender never sees it ---
    await request("/contacts", { method: "POST", cookie: alice.cookie, body: { userId: bob.id } });
    await request("/contacts", { method: "POST", cookie: bob.cookie, body: { userId: alice.id } });
    const stranger = await signup("stranger");

    const cid = `sec-file-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const created = await request("/transfers", {
      method: "POST",
      cookie: alice.cookie,
      body: {
        recipientUserId: bob.id,
        fileName: "restart-dup.txt",
        fileSize: 18,
        status: "completed",
        clientTransferId: cid,
      },
    });
    check("contact transfer with clientTransferId accepted (201)", created.status === 201, `${created.status} ${JSON.stringify(created.body)}`);
    const rowId = created.body?.transfer?.id;
    check("sender response hides savedName", created.body?.transfer?.savedName === null, JSON.stringify(created.body?.transfer));

    const bobBefore = await request("/transfers", { cookie: bob.cookie });
    const bobRowBefore = (bobBefore.body?.transfers ?? []).find((t) => t.id === rowId);
    check(
      "recipient sees the row as received with savedName null before saving",
      bobRowBefore?.direction === "received" && bobRowBefore?.fileName === "restart-dup.txt" && bobRowBefore?.savedName === null,
      JSON.stringify(bobRowBefore),
    );

    const senderPatch = await request(`/transfers/by-client/${encodeURIComponent(cid)}`, {
      method: "PATCH",
      cookie: alice.cookie,
      body: { savedName: "sender-cannot-set.txt" },
    });
    check("sender cannot set the recipient's savedName (404)", senderPatch.status === 404, `${senderPatch.status} ${JSON.stringify(senderPatch.body)}`);

    const strangerPatch = await request(`/transfers/by-client/${encodeURIComponent(cid)}`, {
      method: "PATCH",
      cookie: stranger.cookie,
      body: { savedName: "stranger-cannot-set.txt" },
    });
    check("unrelated user cannot set savedName (404)", strangerPatch.status === 404, `${strangerPatch.status} ${JSON.stringify(strangerPatch.body)}`);

    const emptyPatch = await request(`/transfers/by-client/${encodeURIComponent(cid)}`, {
      method: "PATCH",
      cookie: bob.cookie,
      body: { savedName: "   " },
    });
    check("empty savedName rejected with 400", emptyPatch.status === 400 && emptyPatch.body?.error === "invalid_input", `${emptyPatch.status} ${JSON.stringify(emptyPatch.body)}`);

    const bobPatch = await request(`/transfers/by-client/${encodeURIComponent(cid)}`, {
      method: "PATCH",
      cookie: bob.cookie,
      body: { savedName: "restart-dup (1).txt" },
    });
    check(
      "recipient attaches savedName (200)",
      bobPatch.status === 200 && bobPatch.body?.transfer?.savedName === "restart-dup (1).txt" && bobPatch.body?.transfer?.direction === "received",
      `${bobPatch.status} ${JSON.stringify(bobPatch.body)}`,
    );

    const bobAfter = await request("/transfers", { cookie: bob.cookie });
    const bobRowAfter = (bobAfter.body?.transfers ?? []).find((t) => t.id === rowId);
    check(
      "recipient history returns the saved name with the original fileName kept",
      bobRowAfter?.savedName === "restart-dup (1).txt" && bobRowAfter?.fileName === "restart-dup.txt",
      JSON.stringify(bobRowAfter),
    );

    const aliceAfter = await request("/transfers", { cookie: alice.cookie });
    const aliceRowAfter = (aliceAfter.body?.transfers ?? []).find((t) => t.id === rowId);
    check(
      "sender history keeps the original name and never exposes savedName",
      aliceRowAfter?.fileName === "restart-dup.txt" && aliceRowAfter?.savedName === null && aliceRowAfter?.direction === "sent",
      JSON.stringify(aliceRowAfter),
    );

    // Folders use the same "Name/ (N files)" display string in history.
    const folderCid = `sec-folder-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const folderCreated = await request("/transfers", {
      method: "POST",
      cookie: alice.cookie,
      body: {
        recipientUserId: bob.id,
        fileName: "FolderRename/ (2 files)",
        fileSize: 64,
        status: "completed",
        clientTransferId: folderCid,
      },
    });
    const folderId = folderCreated.body?.transfer?.id;
    const folderPatch = await request(`/transfers/by-client/${encodeURIComponent(folderCid)}`, {
      method: "PATCH",
      cookie: bob.cookie,
      body: { savedName: "FolderRename (1)/ (2 files)" },
    });
    check(
      "recipient attaches a renamed folder's savedName",
      folderPatch.status === 200 && folderPatch.body?.transfer?.savedName === "FolderRename (1)/ (2 files)",
      `${folderPatch.status} ${JSON.stringify(folderPatch.body)}`,
    );
    const aliceFolderList = await request("/transfers", { cookie: alice.cookie });
    const aliceFolderRow = (aliceFolderList.body?.transfers ?? []).find((t) => t.id === folderId);
    check(
      "sender's folder row stays original",
      aliceFolderRow?.fileName === "FolderRename/ (2 files)" && aliceFolderRow?.savedName === null,
      JSON.stringify(aliceFolderRow),
    );

    const unknownCid = await request(`/transfers/by-client/${encodeURIComponent("missing-transfer-id")}`, {
      method: "PATCH",
      cookie: bob.cookie,
      body: { savedName: "whatever.txt" },
    });
    check("unknown clientTransferId rejected with 404", unknownCid.status === 404, `${unknownCid.status} ${JSON.stringify(unknownCid.body)}`);

    // Self-send to the owner's own paired device: the row has no separate
    // recipient (recipientUserId null), so the owner may attach and see the
    // saved name on their own account row.
    const selfCid = `sec-self-device-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const selfCreated = await request("/transfers", {
      method: "POST",
      cookie: alice.cookie,
      body: {
        recipientUserId: alice.id,
        fileName: "self-device.txt",
        fileSize: 5,
        status: "completed",
        clientTransferId: selfCid,
      },
    });
    const selfRowId = selfCreated.body?.transfer?.id;
    check("self-send row has no recipient counterpart", selfCreated.body?.transfer?.counterpart === null, JSON.stringify(selfCreated.body?.transfer));
    const bobSelfPatch = await request(`/transfers/by-client/${encodeURIComponent(selfCid)}`, {
      method: "PATCH",
      cookie: bob.cookie,
      body: { savedName: "bob-cannot-set.txt" },
    });
    check("other user cannot attach savedName to someone's self-send row (404)", bobSelfPatch.status === 404, `${bobSelfPatch.status} ${JSON.stringify(bobSelfPatch.body)}`);
    const selfPatch = await request(`/transfers/by-client/${encodeURIComponent(selfCid)}`, {
      method: "PATCH",
      cookie: alice.cookie,
      body: { savedName: "self-device (1).txt" },
    });
    check(
      "owner attaches savedName to their self-send row",
      selfPatch.status === 200 && selfPatch.body?.transfer?.savedName === "self-device (1).txt",
      `${selfPatch.status} ${JSON.stringify(selfPatch.body)}`,
    );
    const aliceSelfList = await request("/transfers", { cookie: alice.cookie });
    const aliceSelfRow = (aliceSelfList.body?.transfers ?? []).find((t) => t.id === selfRowId);
    check(
      "owner history shows the saved name for the self-send row",
      aliceSelfRow?.fileName === "self-device.txt" && aliceSelfRow?.savedName === "self-device (1).txt",
      JSON.stringify(aliceSelfRow),
    );

    // Device self-send rows are flagged explicitly (no recipient user id).
    const deviceCid = `sec-device-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const deviceCreated = await request("/transfers", {
      method: "POST",
      cookie: alice.cookie,
      body: {
        fileName: "device-send.txt",
        fileSize: 5,
        status: "completed",
        clientTransferId: deviceCid,
        selfSend: true,
      },
    });
    const deviceRowId = deviceCreated.body?.transfer?.id;
    const devicePatch = await request(`/transfers/by-client/${encodeURIComponent(deviceCid)}`, {
      method: "PATCH",
      cookie: alice.cookie,
      body: { savedName: "device-send (1).txt" },
    });
    check(
      "owner attaches savedName to an explicit device self-send row",
      devicePatch.status === 200 && devicePatch.body?.transfer?.savedName === "device-send (1).txt",
      `${devicePatch.status} ${JSON.stringify(devicePatch.body)}`,
    );
    const aliceDeviceList = await request("/transfers", { cookie: alice.cookie });
    const aliceDeviceRow = (aliceDeviceList.body?.transfers ?? []).find((t) => t.id === deviceRowId);
    check(
      "owner history shows the saved name for the device self-send row",
      aliceDeviceRow?.savedName === "device-send (1).txt",
      JSON.stringify(aliceDeviceRow),
    );

    // A one-off (code-room) row has no recipient and is not a self-send, so
    // savedName must not be attachable/visible there.
    const oneOffCid = `sec-oneoff-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const oneOffCreated = await request("/transfers", {
      method: "POST",
      cookie: alice.cookie,
      body: {
        fileName: "oneoff.txt",
        fileSize: 5,
        status: "completed",
        clientTransferId: oneOffCid,
      },
    });
    const oneOffId = oneOffCreated.body?.transfer?.id;
    const oneOffPatch = await request(`/transfers/by-client/${encodeURIComponent(oneOffCid)}`, {
      method: "PATCH",
      cookie: alice.cookie,
      body: { savedName: "oneoff (1).txt" },
    });
    check("one-off row without selfSend cannot be patched (404)", oneOffPatch.status === 404, `${oneOffPatch.status} ${JSON.stringify(oneOffPatch.body)}`);
    const aliceOneOffList = await request("/transfers", { cookie: alice.cookie });
    const aliceOneOffRow = (aliceOneOffList.body?.transfers ?? []).find((t) => t.id === oneOffId);
    check("one-off row savedName stays null", aliceOneOffRow?.savedName === null, JSON.stringify(aliceOneOffRow));

    for (const id of [rowId, folderId, selfRowId, deviceRowId, oneOffId].filter(Boolean)) {
      await request(`/transfers/${id}`, { method: "DELETE", cookie: alice.cookie });
    }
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
