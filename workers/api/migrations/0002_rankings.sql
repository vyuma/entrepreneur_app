-- 週間・月間ランキング。Discord の投稿の本文は保存せず、件数だけを残す
CREATE TABLE rankings (
  key VARCHAR(32) NOT NULL PRIMARY KEY, -- weekly:2027-01-03 / monthly:2027-01-01（発表日）
  attempts INTEGER NOT NULL DEFAULT 1,
  started_at INTEGER NOT NULL,
  total_messages INTEGER,
  total_reactions INTEGER,
  content TEXT, -- 発表文。集計とポイント付与が済んだら入る
  message_id VARCHAR(32) -- 投稿が済んだら入る
);

CREATE TABLE ranking_counts (
  ranking_key VARCHAR(32) NOT NULL,
  discord_id VARCHAR(32) NOT NULL,
  messages INTEGER NOT NULL,
  times_messages INTEGER NOT NULL,
  reactions_given INTEGER NOT NULL,
  reactions_received INTEGER NOT NULL,
  PRIMARY KEY (ranking_key, discord_id)
);
