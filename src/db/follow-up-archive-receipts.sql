CREATE TABLE IF NOT EXISTS follow_up_archive_receipts (
  torrent_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  info_hash CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  verified_files JSON NOT NULL,
  verified_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (torrent_id),
  KEY idx_archive_info_hash (info_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
