# Quartermaster uploader

Prevent addon downgrades, preserve valid ledger files on errors, and guard inbox cache epochs.

## invariants
- Addon downgrade: Refuse an older manifest when a newer addon version is installed.
  over: addon manifest comparisons and installs
  via: TestALateOlderManifestNeverReplacesANewerAddon
  because: A stale manifest must not roll back an installed addon.
  kinds: none
- Ledger kept on failure: Keep the previous ledger file when the server fails or sends invalid data.
  over: ledger sync failures and malformed replies
  via: TestSyncLedgerKeepsTheOldFileWhenTheServerFailsOrSendsABadReply
  because: A failed sync must not corrupt local raid records.
  kinds: none
- Inbox epoch: Keep an inbox epoch newer than a withdrawal marker.
  over: inbox withdrawals against newer cache epochs
  via: TestInboxWithdrawalKeepsEpochNewerThanItsMarker
  because: A stale withdrawal must not erase newer inbox state.
  kinds: none
- Linked cache: Refuse a symlinked inbox cache folder.
  over: inbox cache folder paths
  via: TestInboxEpochRefusesLinkedCacheFolder
  because: Following a symlinked folder can read or alter files outside the game client.
  kinds: none
