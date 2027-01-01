// Stable reason codes from the transfer engine mapped to human messages, plus
// the error type used to abort a send/receive without reporting SUCCESS.

export class TransferError extends Error {
  readonly reason: string;
  readonly canceled: boolean;

  constructor(reason: string, opts: { canceled?: boolean; detail?: string } = {}) {
    super(humanReason(reason, opts.detail));
    this.name = "TransferError";
    this.reason = reason;
    this.canceled = Boolean(opts.canceled);
  }
}

export class Interrupted extends Error {
  constructor() {
    super("interrupted");
    this.name = "Interrupted";
  }
}

export function humanReason(reason: string, detail?: string): string {
  switch (reason) {
    case "not_enough_space":
      return "Not enough local storage space to receive this file.";
    case "passphrase_required":
      return "This transfer is encrypted — enter the sender's passphrase to receive it.";
    case "bad_passphrase":
      return "Incorrect passphrase.";
    case "sink_too_large":
      return "This browser can't stream this transfer to disk and it exceeds the safe in-memory limit.";
    case "legacy_peer_no_folder_encryption":
      return "The other device runs an older client that can't receive encrypted folders. Update it, or send the folder without a passphrase.";
    case "legacy_empty_folder_unsupported":
      return "The other device runs an older client that can't receive a folder with no files. Update it or add a file.";
    case "legacy_manifest_too_large":
      return "The other device runs an older client that can't receive a folder this large (too many files). Update it or send the files separately.";
    case "legacy_folder_encrypted":
      return "The other device sent an encrypted folder using an unsupported older scheme.";
    case "peer_lacks_folder_encryption":
    case "peer_lacks_folder_manifest":
      return "The other device doesn't support this folder transfer mode.";
    case "incompatible_peer":
    case "incompatible_protocol":
    case "incompatible_peer_capabilities":
    case "unexpected_legacy_message":
      return "Incompatible protocol version with the other device. Update both clients.";
    case "hash_mismatch":
    case "digest_mismatch":
    case "decrypt_failed":
    case "integrity_failed":
      return "Integrity check failed — the transfer was corrupted or tampered with.";
    case "size_mismatch":
    case "total_bytes_mismatch":
    case "chunk_count_mismatch":
    case "incomplete_entry":
    case "payload_length_mismatch":
    case "chunk_exceeds_size":
    case "invalid_offset":
    case "invalid_length":
    case "invalid_seq":
    case "chunk_gap":
    case "size_overflow":
      return "Integrity check failed — the received data did not match the manifest.";
    case "write_failed":
    case "opfs_init_failed":
    case "opfs_write_failed":
      return "Failed to save the received file to disk.";
    case "canceled":
      return "Transfer canceled.";
    case "resume_timeout":
    case "resume_rejected":
    case "resume_not_requested":
      return "The other device did not resume the transfer.";
    case "manifest_ack_timeout":
    case "receipt_timeout":
      return "Timed out waiting for confirmation from the other device.";
    case "connection_lost":
      return "The connection was lost before the transfer finished.";
    case "flow_control_violation":
      return "The other device sent data faster than this device could save it.";
    case "invalid_control_message":
    case "invalid_transfer_id":
    case "invalid_kind":
    case "invalid_file_count":
    case "invalid_total_bytes":
    case "invalid_source_key":
    case "invalid_crypto_header":
    case "invalid_manifest_part":
    case "invalid_manifest_order":
    case "invalid_manifest_count":
    case "invalid_entry_start":
    case "invalid_chunk_header":
    case "transfer_mismatch":
    case "manifest_too_large":
    case "invalid_manifest":
    case "invalid_entry":
    case "manifest_identity_mismatch":
    case "file_count_mismatch":
    case "entry_mismatch":
    case "duplicate_path":
    case "too_many_entries":
    case "too_many_dirs":
    case "too_deep":
    case "path_too_long":
    case "invalid_path":
    case "missing_chunk_payload":
    case "unexpected_binary":
    case "unexpected_chunk":
    case "unexpected_manifest_part":
    case "unexpected_transfer_end":
    case "unexpected_entry_end":
      return "Protocol error — the other device sent invalid or unexpected data.";
    case "peer_left":
      return "The other device disconnected";
    case "closed":
      return "Transfer canceled.";
    case "source_changed":
    case "source_read_failed":
      return "The source file changed or could not be read during the transfer.";
    case "autosave_disabled":
      return "Auto-save is not enabled on this desktop app.";
    case "save_cancelled":
      return "Save cancelled — the transfer was not saved.";
    case "native_write_failed":
      return "Failed to save the received file to disk.";
    case "desktop_outdated":
      return "This desktop app is too old for large streaming saves. Update the desktop app.";
    case "save_folder_unsupported":
      return "This browser can't write folders directly — download the .zip instead.";
    default:
      return detail ? `${detail}` : `Transfer failed (${reason}).`;
  }
}
