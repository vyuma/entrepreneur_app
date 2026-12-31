-- 旧 SQLite (back/app.db, alembic d34689fa5ac5 系の最新) と同じスキーマ。alembic_version は引き継がない。

CREATE TABLE point_rate_settings (
  id VARCHAR(36) NOT NULL, 
  minutes_per_point INTEGER NOT NULL, 
  effective_from DATETIME NOT NULL, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id)
);

CREATE TABLE users (
  id VARCHAR(36) NOT NULL, 
  discord_id VARCHAR NOT NULL, 
  username VARCHAR NOT NULL, 
  display_name VARCHAR, 
  avatar_url VARCHAR, 
  bio TEXT, 
  business_desc TEXT, 
  sns_links JSON, 
  discord_channel_id VARCHAR, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, portfolio_public BOOLEAN NOT NULL DEFAULT 0, role VARCHAR NOT NULL DEFAULT 'member', deleted_at DATETIME, display_tier VARCHAR, 
  PRIMARY KEY (id), 
  UNIQUE (discord_id)
);

CREATE TABLE activities (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  activity_date_start DATE NOT NULL, 
  activity_date_end DATE NOT NULL, 
  event_name VARCHAR NOT NULL, 
  outcome VARCHAR NOT NULL, 
  claim_text TEXT NOT NULL, 
  total_participants INTEGER NOT NULL, 
  status VARCHAR NOT NULL, 
  points_awarded INTEGER, 
  reviewed_at DATETIME, 
  discord_message_id VARCHAR, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(user_id) REFERENCES users (id)
);

CREATE TABLE point_logs (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  points INTEGER NOT NULL, 
  reason VARCHAR NOT NULL, 
  reference_id VARCHAR(36), 
  period_year INTEGER NOT NULL, 
  period_month INTEGER NOT NULL, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(user_id) REFERENCES users (id)
);

CREATE TABLE time_logs (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  minutes INTEGER NOT NULL, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(user_id) REFERENCES users (id)
);

CREATE TABLE competition_entries (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  competition_id INTEGER, 
  url VARCHAR NOT NULL, 
  name VARCHAR NOT NULL, 
  status VARCHAR NOT NULL, 
  memo TEXT, 
  result TEXT, 
  deadline_date VARCHAR, 
  event_date_date VARCHAR, 
  activity_id VARCHAR(36), 
  applied_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
  decided_at DATETIME, 
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(user_id) REFERENCES users (id)
);

CREATE TABLE user_skills (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  label VARCHAR NOT NULL, 
  source VARCHAR NOT NULL, 
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(user_id) REFERENCES users (id)
);

CREATE TABLE dashboard_prefs (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  card_key VARCHAR NOT NULL, 
  visible BOOLEAN NOT NULL, 
  "order" INTEGER NOT NULL, 
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(user_id) REFERENCES users (id)
);

CREATE TABLE internal_events (
  id VARCHAR(36) NOT NULL, 
  name VARCHAR NOT NULL, 
  event_date DATE NOT NULL, 
  event_end_date DATE, 
  venue VARCHAR, 
  description TEXT, 
  created_by VARCHAR(36), 
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
  PRIMARY KEY (id)
);

CREATE TABLE admin_audit_logs (
  id VARCHAR(36) NOT NULL, 
  actor_discord_id VARCHAR NOT NULL, 
  actor_role VARCHAR NOT NULL, 
  action VARCHAR NOT NULL, 
  target_type VARCHAR, 
  target_id VARCHAR, 
  detail TEXT, 
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
  PRIMARY KEY (id)
);

CREATE TABLE login_bonuses (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  bonus_date DATE NOT NULL, 
  points INTEGER NOT NULL, 
  streak INTEGER NOT NULL, 
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, lucky_points INTEGER DEFAULT '0' NOT NULL, 
  PRIMARY KEY (id), 
  CONSTRAINT uq_login_bonus_user_date UNIQUE (user_id, bonus_date), 
  FOREIGN KEY(user_id) REFERENCES users (id)
);

CREATE TABLE nuestar_events (
  id VARCHAR(36) NOT NULL, 
  name VARCHAR NOT NULL, 
  description TEXT, 
  event_date DATE, 
  venue VARCHAR, 
  phase VARCHAR NOT NULL, 
  slide_required BOOLEAN DEFAULT '1' NOT NULL, 
  created_by VARCHAR(36), 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, start_time VARCHAR, buffer_seconds INTEGER DEFAULT '60' NOT NULL, 
  PRIMARY KEY (id)
);

CREATE TABLE nuestar_event_entries (
  id VARCHAR(36) NOT NULL, 
  event_id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  title VARCHAR NOT NULL, 
  summary TEXT, 
  team_name VARCHAR, 
  status VARCHAR NOT NULL, 
  slide_url VARCHAR, 
  reject_reason TEXT, 
  reviewed_by VARCHAR(36), 
  reviewed_at DATETIME, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, presenters VARCHAR, talk_seconds INTEGER DEFAULT '180' NOT NULL, qa_seconds INTEGER DEFAULT '0' NOT NULL, order_index INTEGER, scheduled_at VARCHAR, 
  PRIMARY KEY (id), 
  FOREIGN KEY(event_id) REFERENCES nuestar_events (id), 
  FOREIGN KEY(user_id) REFERENCES users (id), 
  CONSTRAINT uq_event_entry_user UNIQUE (event_id, user_id)
);

CREATE TABLE nuestar_event_votes (
  id VARCHAR(36) NOT NULL, 
  event_id VARCHAR(36) NOT NULL, 
  voter_id VARCHAR(36) NOT NULL, 
  entry_id VARCHAR(36) NOT NULL, 
  comment TEXT, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(entry_id) REFERENCES nuestar_event_entries (id), 
  FOREIGN KEY(event_id) REFERENCES nuestar_events (id), 
  FOREIGN KEY(voter_id) REFERENCES users (id), 
  CONSTRAINT uq_event_vote_voter UNIQUE (event_id, voter_id)
);

CREATE TABLE nuestar_event_awards (
  id VARCHAR(36) NOT NULL, 
  event_id VARCHAR(36) NOT NULL, 
  entry_id VARCHAR(36) NOT NULL, 
  name VARCHAR NOT NULL, 
  note TEXT, 
  points INTEGER DEFAULT '0' NOT NULL, 
  created_by VARCHAR(36), 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(entry_id) REFERENCES nuestar_event_entries (id), 
  FOREIGN KEY(event_id) REFERENCES nuestar_events (id)
);

CREATE TABLE morning_settings (
  id VARCHAR(36) NOT NULL, 
  enabled BOOLEAN NOT NULL, 
  start_minute INTEGER NOT NULL, 
  end_minute INTEGER NOT NULL, 
  base_points INTEGER NOT NULL, 
  task_points INTEGER NOT NULL, 
  streak_bonus_per_day INTEGER NOT NULL, 
  streak_bonus_max INTEGER NOT NULL, 
  updated_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, lucky_enabled BOOLEAN DEFAULT '1' NOT NULL, lucky_min_points INTEGER DEFAULT '10' NOT NULL, lucky_max_points INTEGER DEFAULT '30' NOT NULL, post_points INTEGER DEFAULT '10' NOT NULL, post_template TEXT DEFAULT '' NOT NULL, roulette_enabled BOOLEAN DEFAULT '1' NOT NULL, roulette_min_points INTEGER DEFAULT '1' NOT NULL, roulette_max_points INTEGER DEFAULT '5' NOT NULL, 
  PRIMARY KEY (id)
);

CREATE TABLE morning_tasks (
  id VARCHAR(36) NOT NULL, 
  title VARCHAR(120) NOT NULL, 
  description TEXT, 
  sort_order INTEGER NOT NULL, 
  is_active BOOLEAN NOT NULL, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, complete_on_post BOOLEAN DEFAULT '0' NOT NULL, 
  PRIMARY KEY (id)
);

CREATE TABLE morning_tips (
  id VARCHAR(36) NOT NULL, 
  title VARCHAR(120) NOT NULL, 
  body TEXT NOT NULL, 
  sort_order INTEGER NOT NULL, 
  is_active BOOLEAN NOT NULL, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id)
);

CREATE TABLE morning_checkins (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  checkin_date DATE NOT NULL, 
  points INTEGER NOT NULL, 
  streak INTEGER NOT NULL, 
  checkin_minute INTEGER NOT NULL, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, lucky_points INTEGER DEFAULT '0' NOT NULL, roulette_points INTEGER DEFAULT '0' NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(user_id) REFERENCES users (id), 
  CONSTRAINT uq_morning_checkin_user_date UNIQUE (user_id, checkin_date)
);

CREATE TABLE morning_task_dones (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  task_id VARCHAR(36) NOT NULL, 
  done_date DATE NOT NULL, 
  points INTEGER NOT NULL, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(task_id) REFERENCES morning_tasks (id), 
  FOREIGN KEY(user_id) REFERENCES users (id), 
  CONSTRAINT uq_morning_task_done_user_task_date UNIQUE (user_id, task_id, done_date)
);

CREATE TABLE morning_posts (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  post_date DATE NOT NULL, 
  content TEXT NOT NULL, 
  points INTEGER NOT NULL, 
  channel_id VARCHAR(64), 
  message_id VARCHAR(64), 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(user_id) REFERENCES users (id), 
  CONSTRAINT uq_morning_post_user_date UNIQUE (user_id, post_date)
);

CREATE TABLE goals (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  title VARCHAR(200) NOT NULL, 
  detail TEXT, 
  target_date DATE, 
  status VARCHAR(16) DEFAULT 'active' NOT NULL, 
  achieved_at DATETIME, 
  sort_order INTEGER NOT NULL, 
  source VARCHAR(16) NOT NULL, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  updated_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(user_id) REFERENCES users (id)
);

CREATE TABLE "todos" (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  title VARCHAR(200) NOT NULL, 
  detail TEXT, 
  is_done BOOLEAN NOT NULL, 
  done_at DATETIME, 
  sort_order INTEGER NOT NULL, 
  source VARCHAR(16) NOT NULL, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  updated_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  priority INTEGER DEFAULT '1' NOT NULL, 
  goal_id VARCHAR(36), 
  PRIMARY KEY (id), 
  CONSTRAINT fk_todos_goal_id_goals FOREIGN KEY(goal_id) REFERENCES goals (id), 
  FOREIGN KEY(user_id) REFERENCES users (id)
);

CREATE TABLE books (
  id VARCHAR(36) NOT NULL, 
  isbn13 VARCHAR(13) NOT NULL, 
  title VARCHAR(300) NOT NULL, 
  authors VARCHAR(300), 
  publisher VARCHAR(200), 
  published_date VARCHAR(20), 
  cover_url VARCHAR(500), 
  description TEXT, 
  added_by VARCHAR(36), 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(added_by) REFERENCES users (id)
);

CREATE TABLE book_registrations (
  id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  book_id VARCHAR(36) NOT NULL, 
  comment TEXT, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(book_id) REFERENCES books (id), 
  FOREIGN KEY(user_id) REFERENCES users (id), 
  CONSTRAINT uq_book_registration_user_book UNIQUE (user_id, book_id)
);

CREATE TABLE book_reviews (
  id VARCHAR(36) NOT NULL, 
  book_id VARCHAR(36) NOT NULL, 
  user_id VARCHAR(36) NOT NULL, 
  body TEXT NOT NULL, 
  rating INTEGER, 
  created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  updated_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
  PRIMARY KEY (id), 
  FOREIGN KEY(book_id) REFERENCES books (id), 
  FOREIGN KEY(user_id) REFERENCES users (id)
);

CREATE INDEX ix_todos_goal_id ON todos (goal_id);
CREATE UNIQUE INDEX ix_books_isbn13 ON books (isbn13);
CREATE INDEX ix_book_registrations_book_id ON book_registrations (book_id);
CREATE INDEX ix_book_reviews_book_id ON book_reviews (book_id);

CREATE INDEX ix_point_logs_user_id ON point_logs (user_id);
CREATE INDEX ix_time_logs_user_id ON time_logs (user_id);
CREATE INDEX ix_activities_user_id ON activities (user_id);
CREATE INDEX ix_competition_entries_user_id ON competition_entries (user_id);

-- 締切リマインドの送信記録（旧 Bot はメモリに持っていたので再起動で重複していた）
CREATE TABLE sent_reminders (
  entry_id VARCHAR(36) NOT NULL,
  sent_on DATE NOT NULL,
  PRIMARY KEY (entry_id, sent_on)
);

-- 外部 API のレスポンスのキャッシュ（取得元が落ちているときは期限切れでも使う）
CREATE TABLE api_cache (
  key TEXT NOT NULL PRIMARY KEY,
  body TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
