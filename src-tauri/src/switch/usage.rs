use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use super::db::SwitchDatabase;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageRecord {
    pub request_id: String,
    pub app_type: String,
    pub provider_id: String,
    pub model_id: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: Option<f64>,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageSummary {
    pub total_requests: u64,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderUsage {
    pub provider_id: String,
    pub request_count: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelUsage {
    pub model_id: String,
    pub request_count: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DailyCost {
    pub date: String,
    pub cost_usd: Option<f64>,
    pub request_count: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    pub summary: UsageSummary,
    pub by_provider: Vec<ProviderUsage>,
    pub by_model: Vec<ModelUsage>,
    pub daily: Vec<DailyCost>,
}

pub fn record_usage(db: &SwitchDatabase, record: &UsageRecord) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO usage_logs
               (request_id, app_type, provider_id, model_id, input_tokens, output_tokens, cost_usd, cost_available, timestamp)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(request_id) DO NOTHING",
            params![
                record.request_id,
                record.app_type,
                record.provider_id,
                record.model_id,
                record.input_tokens,
                record.output_tokens,
                record.cost_usd.unwrap_or_default(),
                record.cost_usd.is_some(),
                record.timestamp,
            ],
        )?;
        Ok(())
    })
}

pub fn get_usage_report(
    db: &SwitchDatabase,
    app_type: &str,
    days: u32,
) -> anyhow::Result<UsageReport> {
    let since = chrono::Utc::now().timestamp() - (i64::from(days) * 86400);
    db.with_conn(|conn| {
        let snapshot = conn.unchecked_transaction()?;
        let report = UsageReport {
            summary: get_usage_summary(&snapshot, app_type, since)?,
            by_provider: get_usage_by_provider(&snapshot, app_type, since)?,
            by_model: get_usage_by_model(&snapshot, app_type, since)?,
            daily: get_daily_cost(&snapshot, app_type, since)?,
        };
        snapshot.commit()?;
        Ok(report)
    })
}

fn get_usage_summary(
    conn: &Connection,
    app_type: &str,
    since: i64,
) -> rusqlite::Result<UsageSummary> {
    conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0),
                CASE WHEN COUNT(*) = SUM(cost_available) THEN SUM(cost_usd) END
         FROM usage_logs WHERE app_type = ?1 AND timestamp >= ?2",
        params![app_type, since],
        |row| {
            Ok(UsageSummary {
                total_requests: row.get(0)?,
                total_input_tokens: row.get(1)?,
                total_output_tokens: row.get(2)?,
                total_cost_usd: row.get(3)?,
            })
        },
    )
}

fn get_usage_by_provider(
    conn: &Connection,
    app_type: &str,
    since: i64,
) -> rusqlite::Result<Vec<ProviderUsage>> {
    let mut stmt = conn.prepare(
        "SELECT provider_id, COUNT(*), SUM(input_tokens), SUM(output_tokens),
                CASE WHEN COUNT(*) = SUM(cost_available) THEN SUM(cost_usd) END
         FROM usage_logs WHERE app_type = ?1 AND timestamp >= ?2
         GROUP BY provider_id ORDER BY 5 DESC, 2 DESC, 1",
    )?;
    let rows = stmt.query_map(params![app_type, since], |row| {
        Ok(ProviderUsage {
            provider_id: row.get(0)?,
            request_count: row.get(1)?,
            input_tokens: row.get(2)?,
            output_tokens: row.get(3)?,
            cost_usd: row.get(4)?,
        })
    })?;
    rows.collect()
}

fn get_usage_by_model(
    conn: &Connection,
    app_type: &str,
    since: i64,
) -> rusqlite::Result<Vec<ModelUsage>> {
    let mut stmt = conn.prepare(
        "SELECT model_id, COUNT(*), SUM(input_tokens), SUM(output_tokens),
                CASE WHEN COUNT(*) = SUM(cost_available) THEN SUM(cost_usd) END
         FROM usage_logs WHERE app_type = ?1 AND timestamp >= ?2
         GROUP BY model_id ORDER BY 5 DESC, 2 DESC, 1",
    )?;
    let rows = stmt.query_map(params![app_type, since], |row| {
        Ok(ModelUsage {
            model_id: row.get(0)?,
            request_count: row.get(1)?,
            input_tokens: row.get(2)?,
            output_tokens: row.get(3)?,
            cost_usd: row.get(4)?,
        })
    })?;
    rows.collect()
}

fn get_daily_cost(
    conn: &Connection,
    app_type: &str,
    since: i64,
) -> rusqlite::Result<Vec<DailyCost>> {
    let mut stmt = conn.prepare(
        "SELECT date(timestamp, 'unixepoch') as d,
                CASE WHEN COUNT(*) = SUM(cost_available) THEN SUM(cost_usd) END, COUNT(*)
         FROM usage_logs WHERE app_type = ?1 AND timestamp >= ?2
         GROUP BY d ORDER BY d ASC",
    )?;
    let rows = stmt.query_map(params![app_type, since], |row| {
        Ok(DailyCost {
            date: row.get(0)?,
            cost_usd: row.get(1)?,
            request_count: row.get(2)?,
        })
    })?;
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_existing_costs_and_counts_each_observation_once() {
        let db = SwitchDatabase::open_in_memory().unwrap();
        let now = chrono::Utc::now().timestamp();
        db.with_conn(|conn| {
            conn.execute_batch(
                "DROP TABLE usage_logs;
                 CREATE TABLE usage_logs (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   app_type TEXT NOT NULL,
                   provider_id TEXT NOT NULL,
                   model_id TEXT NOT NULL DEFAULT '',
                   input_tokens INTEGER NOT NULL DEFAULT 0,
                   output_tokens INTEGER NOT NULL DEFAULT 0,
                   cost_usd REAL NOT NULL DEFAULT 0.0,
                   timestamp INTEGER NOT NULL
                 );",
            )?;
            conn.execute(
                "INSERT INTO usage_logs (app_type, provider_id, model_id, input_tokens, output_tokens, cost_usd, timestamp)
                 VALUES ('claude', 'anthropic', 'legacy-model', 11, 21, 0.50, ?1)",
                [now],
            )?;
            super::super::schema::init_tables(conn)?;
            super::super::schema::init_tables(conn)?;
            Ok(())
        }).unwrap();

        let existing = get_usage_report(&db, "claude", 7).unwrap();
        assert_eq!(existing.summary.total_cost_usd, Some(0.5));
        assert_eq!(existing.daily[0].cost_usd, Some(0.5));

        let saved = UsageRecord {
            request_id: "capture-id".into(),
            app_type: "claude".into(),
            provider_id: "anthropic".into(),
            model_id: "observed-model".into(),
            input_tokens: 12,
            output_tokens: 22,
            cost_usd: None,
            timestamp: now,
        };
        record_usage(&db, &saved).unwrap();
        record_usage(&db, &saved).unwrap();
        let old = UsageRecord {
            request_id: "old-capture-id".into(),
            timestamp: now - 14 * 86400,
            ..saved
        };
        record_usage(&db, &old).unwrap();

        let report = get_usage_report(&db, "claude", 7).unwrap();
        assert_eq!(report.summary.total_requests, 2);
        assert_eq!(report.summary.total_input_tokens, 23);
        assert_eq!(report.summary.total_output_tokens, 43);
        assert_eq!(report.summary.total_cost_usd, None);
        assert_eq!(report.by_provider[0].cost_usd, None);
        assert_eq!(report.by_model[0].model_id, "legacy-model");
        assert_eq!(report.by_model[0].cost_usd, Some(0.5));
        assert_eq!(report.by_model[1].cost_usd, None);
        assert_eq!(report.daily[0].cost_usd, None);
        assert_eq!(
            get_usage_report(&db, "claude", 30)
                .unwrap()
                .summary
                .total_requests,
            3
        );
    }
}
