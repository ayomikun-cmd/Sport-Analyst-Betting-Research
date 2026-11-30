CREATE TABLE IF NOT EXISTS profiles (
  user_id TEXT PRIMARY KEY,
  handle TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  bio TEXT CHECK (bio IS NULL OR length(bio) <= 280),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS follows (
  follower_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  tipster_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (follower_id, tipster_id),
  CHECK (follower_id <> tipster_id)
);

CREATE TABLE IF NOT EXISTS slip_posts (
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  bookmaker TEXT NOT NULL,
  booking_code TEXT,
  source_url TEXT,
  caption TEXT CHECK (caption IS NULL OR length(caption) <= 1000),
  total_odds REAL CHECK (total_odds IS NULL OR total_odds > 1),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'won', 'lost', 'void', 'invalid')),
  visibility TEXT NOT NULL DEFAULT 'public'
    CHECK (visibility IN ('public', 'private')),
  posted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  settled_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (booking_code IS NOT NULL OR source_url IS NOT NULL OR caption IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS slip_legs (
  post_id TEXT NOT NULL REFERENCES slip_posts(id) ON DELETE CASCADE,
  leg_number INTEGER NOT NULL CHECK (leg_number > 0),
  event_name TEXT NOT NULL,
  market TEXT NOT NULL,
  selection TEXT NOT NULL,
  odds REAL CHECK (odds IS NULL OR odds > 1),
  starts_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'won', 'lost', 'void')),
  PRIMARY KEY (post_id, leg_number)
);

CREATE TABLE IF NOT EXISTS post_stars (
  post_id TEXT NOT NULL REFERENCES slip_posts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (post_id, user_id)
);

CREATE TABLE IF NOT EXISTS post_comments (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES slip_posts(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS custom_feeds (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  sports_json TEXT NOT NULL DEFAULT '[]',
  min_odds REAL CHECK (min_odds IS NULL OR min_odds > 1),
  max_odds REAL CHECK (max_odds IS NULL OR max_odds > 1),
  min_legs INTEGER CHECK (min_legs IS NULL OR min_legs > 0),
  max_legs INTEGER CHECK (max_legs IS NULL OR max_legs > 0),
  min_tipster_roi REAL,
  alerts_enabled INTEGER NOT NULL DEFAULT 0 CHECK (alerts_enabled IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (min_odds IS NULL OR max_odds IS NULL OR min_odds <= max_odds),
  CHECK (min_legs IS NULL OR max_legs IS NULL OR min_legs <= max_legs)
);

CREATE INDEX IF NOT EXISTS idx_follows_tipster
  ON follows (tipster_id, follower_id);

CREATE INDEX IF NOT EXISTS idx_slip_posts_feed
  ON slip_posts (visibility, posted_at DESC);

CREATE INDEX IF NOT EXISTS idx_slip_posts_author
  ON slip_posts (author_id, posted_at DESC);

CREATE INDEX IF NOT EXISTS idx_slip_legs_start
  ON slip_legs (starts_at);

CREATE INDEX IF NOT EXISTS idx_post_comments_recent
  ON post_comments (post_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_custom_feeds_owner_order
  ON custom_feeds (owner_id, sort_order);
