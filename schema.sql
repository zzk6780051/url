CREATE TABLE IF NOT EXISTS links (
  code       TEXT PRIMARY KEY,
  url        TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  hits       INTEGER NOT NULL DEFAULT 0
);

-- 访问密码：可配置多个，每个可单独开关、备注、限制时间段与次数
CREATE TABLE IF NOT EXISTS access_passwords (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  password   TEXT NOT NULL UNIQUE,
  note       TEXT NOT NULL DEFAULT '',
  enabled    INTEGER NOT NULL DEFAULT 1,
  max_uses   INTEGER NOT NULL DEFAULT 0,          -- 0 表示每个时间段不限次数
  windows    TEXT NOT NULL DEFAULT '[]',          -- JSON: [{type,days,date,start,end}]
  used_count INTEGER NOT NULL DEFAULT 0,          -- 当前时间段已使用次数（与 access_logs 解耦，日志会被裁剪）
  period_start INTEGER NOT NULL DEFAULT 0,        -- used_count 所属时间段的起始毫秒时间戳，0 表示尚未计数
  created_at INTEGER NOT NULL
);

-- 访问密码使用记录，只保留最近 10 条（成功和失败都记录）
CREATE TABLE IF NOT EXISTS access_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  password_id INTEGER NOT NULL,                  -- 未匹配到任何访问密码时为 0
  note        TEXT NOT NULL DEFAULT '',
  used_at     INTEGER NOT NULL,
  success     INTEGER NOT NULL DEFAULT 1,        -- 1 成功 / 0 失败
  reason      TEXT NOT NULL DEFAULT ''           -- 失败原因，例如「密码错误」「超出使用次数」
);

CREATE INDEX IF NOT EXISTS idx_access_logs_password ON access_logs (password_id, used_at);
