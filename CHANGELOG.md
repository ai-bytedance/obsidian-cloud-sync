# Changelog

## 2.0.0

### Important upgrade notice

This major release introduces a new synchronization engine, credential storage, and encrypted file format. It does not migrate 1.x credentials, synchronization checkpoints, or encrypted files. Back up the vault and remote data, retain the previous plugin and original encryption key for old encrypted content, and configure a separate remote directory before syncing. The new setup confirmation blocks automatic and manual synchronization until acknowledged. Deletion propagation and automatic synchronization start disabled.

### Features

- Unified WebDAV, GitHub, Google Drive, OneDrive, and desktop iCloud Drive directory backends.
- Sync previews, per-provider policies and tasks, confirmed operation history, cancellation, and deletion guards.
- Verified file writes, recoverable conflict backups, text comparisons and manual merge copies.
- Conditional file moves and rename detection, where the provider supports them.
- OAuth authorization, local credential protection, and encrypted resumable upload checkpoints.
- Responsive settings interface using Obsidian theme variables.

### Validation and limits

Automated regression and local OAuth loopback tests, including simulated API responses and real local filesystem operations, are included. Full real-account and mobile-device validation remains outstanding. Directory-level atomic moves and automatic empty-directory deletion are intentionally not enabled. This release remains under active development; test with a separate vault before using important data.
