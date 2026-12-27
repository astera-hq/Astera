/**
 * Pool utilization/rate history and daily analytics summary tables for Postgres,
 * completing the migration off the legacy SQLite schema (#1872).
 */

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS pool_history (
      token TEXT NOT NULL,
      snapshot_date TEXT NOT NULL,
      deposited DOUBLE PRECISION NOT NULL DEFAULT 0,
      deployed DOUBLE PRECISION NOT NULL DEFAULT 0,
      utilization DOUBLE PRECISION NOT NULL DEFAULT 0,
      default_rate DOUBLE PRECISION NOT NULL DEFAULT 0,
      PRIMARY KEY (token, snapshot_date)
    );

    CREATE TABLE IF NOT EXISTS analytics_summary (
      snapshot_date TEXT PRIMARY KEY,
      tvl DOUBLE PRECISION NOT NULL DEFAULT 0,
      volume DOUBLE PRECISION NOT NULL DEFAULT 0,
      default_rate DOUBLE PRECISION NOT NULL DEFAULT 0,
      active_invoices INTEGER NOT NULL DEFAULT 0
    );
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS analytics_summary;
    DROP TABLE IF EXISTS pool_history;
  `);
};
