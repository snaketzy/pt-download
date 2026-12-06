CREATE TABLE IF NOT EXISTS follow_up_rules (
  rule_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  site VARCHAR(32) NOT NULL,
  category VARCHAR(32) NOT NULL,
  title VARCHAR(255) NOT NULL,
  imdb_id VARCHAR(20) DEFAULT NULL,
  keywords JSON NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  cancelled_at DATETIME DEFAULT NULL,
  PRIMARY KEY (rule_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS follow_up_candidates (
  rule_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  torrent_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  title TEXT NOT NULL,
  size_bytes BIGINT UNSIGNED NOT NULL,
  free_type VARCHAR(16) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (rule_key, torrent_id),
  KEY idx_follow_up_candidate_torrent (torrent_id),
  CONSTRAINT fk_follow_up_candidate_rule FOREIGN KEY (rule_key)
    REFERENCES follow_up_rules (rule_key) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
