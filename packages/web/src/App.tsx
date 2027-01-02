import { useCallback, useEffect, useRef, useState } from "react";
import { AuthProvider, useAuth } from "./auth/AuthContext";
import { PresenceProvider } from "./presence/PresenceContext";
import { AppShell } from "./components/AppShell";
import { GlobalTransfers } from "./components/GlobalTransfers";
import { api } from "./api";
import { flushPendingSavedNames, recordSavedName, setSavedNameSyncedHandler } from "./savedNames";
import type { CompletedTransfer } from "./transfers";

function Root() {
  const { user } = useAuth();
  const [historyKey, setHistoryKey] = useState(0);
  const recordedRef = useRef<Set<string>>(new Set());
  const userRef = useRef(user);
  userRef.current = user;

  useEffect(() => {
    setSavedNameSyncedHandler(() => setHistoryKey((k) => k + 1));
    return () => setSavedNameSyncedHandler(null);
  }, []);

  // Finish any saved-name updates left pending by a previous session (e.g. the
  // app restarted before the sender's history row existed).
  useEffect(() => {
    void flushPendingSavedNames(user?.id);
  }, [user?.id]);

  // Record finished transfers to history (signed-in users only). The sender
  // writes the row; the recipient sees it via the FK and attaches the name
  // the file/folder was actually saved as. Deduped by transfer id.
  const recordComplete = useCallback(async (t: CompletedTransfer) => {
    if (!userRef.current || recordedRef.current.has(t.id)) return;
    recordedRef.current.add(t.id);
    if (t.direction === "send") {
      try {
        await api.createTransfer({
          recipientUserId: t.counterpartUserId || undefined,
          fileName: t.name || "file",
          fileSize: t.size,
          status: t.status,
          failureReason: t.reason,
          clientTransferId: t.id,
          selfSend: t.selfSend,
        });
      } catch {
        /* best-effort */
      }
    } else {
      await recordSavedName(t, userRef.current.id);
    }
    setHistoryKey((k) => k + 1);
  }, []);

  return (
    <PresenceProvider onTransferComplete={recordComplete}>
      <AppShell recordComplete={recordComplete} historyKey={historyKey} />
      <GlobalTransfers />
    </PresenceProvider>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <Root />
    </AuthProvider>
  );
}
