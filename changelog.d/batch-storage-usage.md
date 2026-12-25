### Changed

- Storage usage reads conversation sizes in small batches, and a conversation with more than 500 messages is read in pages of 500 with a yield between pages. Each batch query only reads the first page of each conversation through the database index, so a conversation with many messages does not make the scan read every message. A large list makes fewer database queries while the scan yields between batches. File-only scans keep their existing behavior.
