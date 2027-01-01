import { useEffect, useState } from "react";
import { ServerForm } from "./ServerForm";

export function ServerSettings() {
  const native = typeof window !== "undefined" ? window.owlsend : undefined;
  const supported = Boolean(native?.isDesktop && native.serverGet && native.serverTest && native.serverSet);
  const [current, setCurrent] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    if (!supported || !native?.serverGet) return;
    void native
      .serverGet()
      .then((url) => setCurrent(url))
      .catch(() => setCurrent(null));
  }, [supported, native]);

  if (!supported || current === undefined) return null;

  return (
    <div className="card">
      <div className="section-label">Server</div>
      <p className="muted" style={{ marginTop: -4, marginBottom: 12, fontSize: 12.5 }}>
        {current ? (
          <>
            Connected to <span className="rs-path">{current}</span>
          </>
        ) : (
          "No server configured yet."
        )}
      </p>
      <ServerForm key={current ?? ""} initialUrl={current ?? ""} />
      <p className="muted" style={{ marginTop: 10, marginBottom: 0, fontSize: 12 }}>
        Changing the server reloads the app. Finish or cancel active transfers first.
      </p>
    </div>
  );
}
