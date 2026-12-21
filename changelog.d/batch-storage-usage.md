### Changed

- Storage usage reads conversation sizes in small batches. A large list makes fewer database queries while the scan yields between batches. File-only scans keep their existing behavior.
