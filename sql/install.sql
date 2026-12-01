-- Run once against the server database (oxmysql's mysql_connection_string points at it).
-- The constraints are the last line of defence: a bug in the resource cannot write an empty or
-- oversized stack, a stack for an inventory that does not exist, or two items in one slot.

CREATE TABLE IF NOT EXISTS inventory_characters (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  -- Rockstar license identifier: stable across name changes and reconnects. One character per license.
  license VARCHAR(64) NOT NULL,
  name VARCHAR(64) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY inventory_characters_license (license)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One row per container: player:<charId>, trunk:<plate>, stash:<id>, drop:<uuid>.
-- The row is the lock: every operation takes it FOR UPDATE before touching the items inside.
CREATE TABLE IF NOT EXISTS inventory_inventories (
  -- Binary collation: the order of ORDER BY id (the lock order) must not depend on locale rules.
  id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  kind ENUM('player', 'trunk', 'stash', 'drop') NOT NULL,
  slots SMALLINT UNSIGNED NOT NULL,
  -- Grams.
  max_weight INT UNSIGNED NOT NULL,
  -- Incremented by every change; clients send the version they saw and stale requests are refused.
  version INT UNSIGNED NOT NULL DEFAULT 0,
  -- Only for containers standing in the world (stashes, drops).
  x FLOAT NULL,
  y FLOAT NULL,
  z FLOAT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT inventory_inventories_slots CHECK (slots BETWEEN 1 AND 200),
  CONSTRAINT inventory_inventories_weight CHECK (max_weight > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS inventory_items (
  inventory_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  slot SMALLINT UNSIGNED NOT NULL,
  item VARCHAR(32) NOT NULL,
  -- An empty slot is a deleted row, never a row with 0.
  count INT UNSIGNED NOT NULL,
  -- Only unique items (weapons, documents) carry metadata; a JSON object as text.
  metadata TEXT NULL,
  -- (inventory, slot) is the key: two items can't share a slot, a second INSERT fails.
  PRIMARY KEY (inventory_id, slot),
  KEY inventory_items_item (inventory_id, item),
  CONSTRAINT inventory_items_count CHECK (count BETWEEN 1 AND 1000),
  CONSTRAINT inventory_items_metadata CHECK (metadata IS NULL OR JSON_VALID(metadata)),
  CONSTRAINT inventory_items_inventory_fk FOREIGN KEY (inventory_id) REFERENCES inventory_inventories (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Append-only: one row per change of one inventory. Deliberately no foreign key: the history
-- outlives a deleted drop. Summing delta per (inventory, item) gives the current contents.
CREATE TABLE IF NOT EXISTS inventory_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  inventory_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  action ENUM('add', 'remove', 'move', 'give', 'drop', 'use') NOT NULL,
  item VARCHAR(32) NOT NULL,
  delta INT NOT NULL,
  slot SMALLINT UNSIGNED NULL,
  other_inventory VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  -- Character that caused it; NULL when another resource did (an export call).
  actor_id INT UNSIGNED NULL,
  reason VARCHAR(32) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY inventory_log_inventory (inventory_id, id),
  KEY inventory_log_actor (actor_id),
  KEY inventory_log_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
