import type { DragEvent, ReactNode } from "react";
import { useObjectUrl } from "../useObjectUrl";

// Anchor for a received file: the blob URL exists only while the anchor is
// mounted and is revoked when it unmounts (or the blob changes).
export function DownloadLink({
  blob,
  name,
  className,
  title,
  draggable,
  onDragStart,
  children,
}: {
  blob?: Blob;
  name: string;
  className?: string;
  title?: string;
  draggable?: boolean;
  onDragStart?: (e: DragEvent) => void;
  children: ReactNode;
}) {
  const url = useObjectUrl(blob);
  if (!url) return null;
  return (
    <a
      className={className}
      href={url}
      download={name}
      title={title}
      draggable={draggable}
      onDragStart={onDragStart}
    >
      {children}
    </a>
  );
}
