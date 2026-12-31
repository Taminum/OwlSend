import { useLayoutEffect, useState } from "react";

// Mint an object URL for a received blob only while the consuming element is
// mounted, and revoke it on unmount/blob change. Creating it in a layout effect
// makes the URL available before first paint without leaking on double renders.
export function useObjectUrl(blob: Blob | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!blob) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => {
      URL.revokeObjectURL(next);
    };
  }, [blob]);
  return url;
}
