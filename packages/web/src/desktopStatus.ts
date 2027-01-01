// Aggregates active transfers from every session (code rooms + presence) and
// reports a generic count/progress label to the Tauri tray and close guard.
// Labels never include file names, so the tray and notifications stay
// privacy-friendly by construction.
import { getNative } from "./transfer/native";

export interface TransferStatusSource {
  active: number;
  label: string;
  percent: number;
}

const sources = new Map<string, TransferStatusSource>();
let timer: ReturnType<typeof setTimeout> | null = null;
let lastKey = "";

function aggregate(): { active: number; label: string; key: string } {
  let active = 0;
  let weighted = 0;
  let weight = 0;
  const activeSources: TransferStatusSource[] = [];
  for (const source of sources.values()) {
    if (source.active <= 0) continue;
    active += source.active;
    activeSources.push(source);
    if (Number.isFinite(source.percent) && source.percent >= 0) {
      weighted += source.percent * source.active;
      weight += source.active;
    }
  }
  if (active === 0) {
    return { active: 0, label: "No active transfers", key: "0" };
  }
  if (activeSources.length === 1) {
    const label = activeSources[0].label;
    return { active, label, key: `${active}|${label}` };
  }
  const percent = weight > 0 ? Math.round(weighted / weight) : 0;
  const label = `${active} active transfers${percent > 0 ? ` · ${percent}%` : ""}`;
  return { active, label, key: `${active}|${label}` };
}

function flush(): void {
  timer = null;
  const native = getNative();
  if (!native?.setTransferStatus) return;
  const current = aggregate();
  if (current.key === lastKey) return;
  lastKey = current.key;
  void native.setTransferStatus({ active: current.active, label: current.label }).catch(() => {});
}

export function reportTransferStatus(
  source: string,
  status: TransferStatusSource | null,
): void {
  const before = aggregate();
  if (status && status.active > 0) sources.set(source, status);
  else sources.delete(source);
  const after = aggregate();
  if (after.key === before.key) return;
  if (after.active !== before.active || after.active === 0) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    flush();
    return;
  }
  if (!timer) timer = setTimeout(flush, 300);
}
