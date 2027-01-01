import { ServerForm } from "./ServerForm";

export function ServerSetupScreen() {
  return (
    <div className="view" style={{ maxWidth: 520, margin: "48px auto" }}>
      <div className="card">
        <div className="panel-title">Connect to your server</div>
        <p className="muted" style={{ marginTop: -6, marginBottom: 16 }}>
          Enter the address of the OwlSend server you deployed. The app talks to that server&apos;s
          API and signaling endpoints. You can change it later in Settings.
        </p>
        <ServerForm />
      </div>
    </div>
  );
}
