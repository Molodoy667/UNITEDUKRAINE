CREATE TABLE IF NOT EXISTS music_api_budget (
  provider VARCHAR(40) NOT NULL,
  budget_day DATE NOT NULL,
  spent INT UNSIGNED NOT NULL DEFAULT 0,
  reserved INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY(provider,budget_day)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS music_api_calls (
  id CHAR(36) NOT NULL PRIMARY KEY,
  provider VARCHAR(40) NOT NULL,
  operation VARCHAR(16) NOT NULL,
  budget_day DATE NOT NULL,
  reserved_cost INT UNSIGNED NOT NULL,
  charged_cost INT UNSIGNED NULL,
  http_status SMALLINT UNSIGNED NULL,
  uncertain TINYINT UNSIGNED NOT NULL DEFAULT 0,
  state VARCHAR(12) NOT NULL,
  request_id VARCHAR(100) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at DATETIME NULL,
  INDEX music_call_day(provider,budget_day,state),
  CONSTRAINT music_call_budget FOREIGN KEY(provider,budget_day) REFERENCES music_api_budget(provider,budget_day)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
