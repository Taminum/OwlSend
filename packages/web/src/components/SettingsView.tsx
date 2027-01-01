import { useAuth } from "../auth/AuthContext";
import { AuthScreen } from "./AuthScreen";
import { AccountPanel } from "./AccountPanel";
import { AccentPicker } from "./AccentPicker";
import { DisplaySettings } from "./DisplaySettings";
import { NotificationsSettings } from "./NotificationsSettings";
import { AutoSaveSettings } from "./AutoSaveSettings";
import { PairedDevices } from "./PairedDevices";
import { DesktopAppCard } from "./DesktopAppCard";
import { DesktopSettings } from "./DesktopSettings";
import { ServerSettings } from "./ServerSettings";

export function SettingsView() {
  const { user, logout } = useAuth();

  return (
    <div className="view">
      <DesktopAppCard />
      <ServerSettings />
      <DesktopSettings />
      <AccentPicker />
      <DisplaySettings />
      <NotificationsSettings />
      <AutoSaveSettings />
      {user ? (
        <>
          <AccountPanel />
          <PairedDevices />
          <button className="btn btn-ghost" onClick={() => void logout()}>
            Sign out
          </button>
        </>
      ) : (
        <AuthScreen />
      )}
    </div>
  );
}
