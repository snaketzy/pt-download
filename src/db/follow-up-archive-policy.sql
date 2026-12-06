CREATE TABLE IF NOT EXISTS follow_up_archive_policy (
  policy_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  policy_value VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (policy_key)
) ENGINE=InnoDB;

INSERT INTO follow_up_archive_policy (policy_key, policy_value)
VALUES ('directory_naming', 'torrent_top_level')
ON DUPLICATE KEY UPDATE policy_value = VALUES(policy_value);
