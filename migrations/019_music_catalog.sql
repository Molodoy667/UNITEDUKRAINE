CREATE TABLE IF NOT EXISTS music_permissions (
  provider VARCHAR(40) NOT NULL,
  external_id VARCHAR(32) NOT NULL,
  game_use TINYINT UNSIGNED NOT NULL DEFAULT 0,
  metadata_seconds INT UNSIGNED NOT NULL DEFAULT 0,
  stream_cache_seconds INT UNSIGNED NOT NULL DEFAULT 0,
  category_hint TINYINT UNSIGNED NULL,
  evidence VARCHAR(1000) NOT NULL,
  expires_at DATETIME NULL,
  PRIMARY KEY(provider,external_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS music_catalog_tracks (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  provider VARCHAR(40) NOT NULL,
  external_id VARCHAR(32) NOT NULL,
  legacy_name VARCHAR(63) COLLATE utf8mb4_bin NOT NULL,
  title VARCHAR(500) NOT NULL,
  artist VARCHAR(255) NOT NULL,
  source_url VARCHAR(1000) NOT NULL,
  image_url VARCHAR(1000) NULL,
  licence VARCHAR(100) NULL,
  genre VARCHAR(100) NULL,
  category TINYINT UNSIGNED NOT NULL DEFAULT 3,
  duration_ms INT UNSIGNED NOT NULL,
  released_at DATETIME NULL,
  metadata_expires_at DATETIME NOT NULL,
  available TINYINT UNSIGNED NOT NULL DEFAULT 1,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY music_source(provider,external_id),
  UNIQUE KEY music_legacy_name(legacy_name),
  INDEX music_category(category,available,metadata_expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS music_sessions (
  token_hash CHAR(64) NOT NULL PRIMARY KEY,
  account_id INT NOT NULL,
  expires_at DATETIME NOT NULL,
  INDEX music_session_account(account_id,expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS music_stream_tickets (
  token_hash CHAR(64) NOT NULL PRIMARY KEY,
  track_id INT UNSIGNED NOT NULL,
  account_id INT NOT NULL,
  server_id INT NOT NULL DEFAULT 0,
  vehicle_id INT NOT NULL DEFAULT 0,
  expires_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX music_ticket_expiry(expires_at),
  CONSTRAINT music_ticket_track FOREIGN KEY(track_id) REFERENCES music_catalog_tracks(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS music_playlists (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  account_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY music_playlist_owner(account_id,name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS music_playlist_items (
  playlist_id INT UNSIGNED NOT NULL,
  track_id INT UNSIGNED NOT NULL,
  added_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(playlist_id,track_id),
  CONSTRAINT music_item_list FOREIGN KEY(playlist_id) REFERENCES music_playlists(id) ON DELETE CASCADE,
  CONSTRAINT music_item_track FOREIGN KEY(track_id) REFERENCES music_catalog_tracks(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS music_listens (
  id CHAR(48) NOT NULL PRIMARY KEY,
  account_id INT NOT NULL,
  track_id INT UNSIGNED NOT NULL,
  seconds_played INT UNSIGNED NOT NULL DEFAULT 0,
  started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  qualified TINYINT UNSIGNED NOT NULL DEFAULT 0,
  INDEX music_trend(qualified,started_at,track_id),
  INDEX music_history(account_id,started_at),
  CONSTRAINT music_listen_track FOREIGN KEY(track_id) REFERENCES music_catalog_tracks(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS music_rate_limits (
  bucket VARCHAR(100) NOT NULL PRIMARY KEY,
  attempts INT UNSIGNED NOT NULL,
  reset_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
