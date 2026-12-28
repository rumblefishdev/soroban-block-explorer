//! ClickHouse-backed checks of the pool chart (tasks 0374, 0597): the
//! real `init.sql`, the real queries, a throwaway database per test. The price
//! series is a `prices` view on production; a test ClickHouse without one gets
//! a plain table of the same columns, created here and dropped after. The
//! tests share that table, so they run one at a time. Gated on `CH_URL` like
//! the other DB-backed tests in this crate.
//!
//!   CH_URL=http://localhost:8123 CH_USER=default CH_PASSWORD=… \
//!     cargo test -p api get_pool_chart::ch_tests -- --test-threads=1

use chrono::{Duration, Utc};

use super::{fetch_pool_chart, fetch_soroban_volume_series};
use crate::liquidity_pools::queries::usd_analytics::{
    PoolChartContext, PoolPriceContext, PriceLeg,
};

const DB: &str = "api_test_0374_soroban_volume_series";
const POOL: &str = "5959595959595959595959595959595959595959595959595959595959595959";
/// A three-leg pool: legs 101 (A), 103 (B) and 104 (C, no price).
const POOL3: &str = "5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a";
/// Leg A's price identity: a code no real feed uses, so the rows this test
/// adds to a shared `prices` table cannot be confused with anything.
const CODE: &str = "TST0374";
/// The three-leg pool's leg B, priced at 2.0 on day A.
const CODE_B: &str = "TST0374B";
const ISSUER: &str = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

/// Day A (six days back) has a leg-A close of 0.5; day B (two days back) has
/// none within the 48 h carry. On day A: a trade selling 2 A, written twice;
/// a trade buying 1 A; a deposit of 100 A. On day B: a trade of 4 A.
///
/// The three-leg pool trades on day A: 3 B for C (a trade that never touches
/// leg A), 1 A for C, and 2 A for B — each counted once, on its lowest leg.
#[tokio::test]
async fn soroban_volume_series() {
    let Some(base) = crate::common::ch::test_client_from_env() else {
        eprintln!("CH_URL unset — skipping soroban volume series check");
        return;
    };
    let price_engine: Vec<String> = base
        .query("SELECT engine FROM system.tables WHERE database = 'prices' AND name = 'price_usd_series'")
        .fetch_all()
        .await
        .expect("read system.tables");
    if price_engine.iter().any(|e| e != "MergeTree") {
        eprintln!("prices.price_usd_series is a real view here — skipping");
        return;
    }
    let created_prices = price_engine.is_empty();
    for sql in [
        "CREATE DATABASE IF NOT EXISTS prices",
        "CREATE TABLE IF NOT EXISTS prices.price_usd_series (asset_kind String, asset_code String, \
         issuer_address String, contract_address String, bucket DateTime, close_usd Decimal(38, 14)) \
         ENGINE = MergeTree ORDER BY (asset_kind, asset_code, issuer_address, bucket)",
        // A table left by a run from before the key carried the contract.
        "ALTER TABLE prices.price_usd_series ADD COLUMN IF NOT EXISTS contract_address String AFTER issuer_address",
    ] {
        base.query(sql).execute().await.expect("prices table");
    }
    base.query(&format!("DROP DATABASE IF EXISTS {DB}"))
        .execute()
        .await
        .expect("drop leftover throwaway db");
    base.query(&format!("CREATE DATABASE {DB}"))
        .execute()
        .await
        .expect("create throwaway db");
    let ch = base.clone().with_database(DB);
    db_clickhouse::apply_init_sql(&ch)
        .await
        .expect("apply init.sql");
    ch.query("SYSTEM STOP MERGES pool_movements")
        .execute()
        .await
        .expect("stop merges");

    let day_a = "toStartOfDay(now()) - INTERVAL 6 DAY";
    let day_b = "toStartOfDay(now()) - INTERVAL 2 DAY";
    let sell = format!(
        "INSERT INTO pool_movements (pool_id, ledger_sequence, application_order, operation_index, event_index, event_kind, asset_id, amount) VALUES \
         (unhex('{POOL}'), 100, 1, 0, 0, 0, 101, -20000000), (unhex('{POOL}'), 100, 1, 0, 0, 0, 102, 9)"
    );
    for sql in [
        format!(
            "INSERT INTO liquidity_pools (pool_id, fee_bps, last_updated_ledger, pool_kind, legs) VALUES \
             (unhex('{POOL}'), 30, 1, 1, [101, 102]), \
             (unhex('{POOL3}'), 30, 1, 1, [101, 103, 104])"
        ),
        format!(
            "INSERT INTO pool_movements (pool_id, ledger_sequence, application_order, operation_index, event_index, event_kind, asset_id, amount) VALUES \
             (unhex('{POOL3}'), 100, 3, 0, 0, 0, 103, 30000000), (unhex('{POOL3}'), 100, 3, 0, 0, 0, 104, -29000000), \
             (unhex('{POOL3}'), 101, 3, 0, 0, 0, 101, -10000000), (unhex('{POOL3}'), 101, 3, 0, 0, 0, 104, 11000000), \
             (unhex('{POOL3}'), 101, 4, 0, 0, 0, 101, 20000000), (unhex('{POOL3}'), 101, 4, 0, 0, 0, 103, -900000)"
        ),
        format!(
            "INSERT INTO ledgers (sequence, closed_at) VALUES \
             (100, {day_a} + INTERVAL 12 HOUR), (101, {day_a} + INTERVAL 13 HOUR), \
             (200, {day_b} + INTERVAL 12 HOUR)"
        ),
        sell.clone(),
        sell,
        format!(
            "INSERT INTO pool_movements (pool_id, ledger_sequence, application_order, operation_index, event_index, event_kind, asset_id, amount) VALUES \
             (unhex('{POOL}'), 101, 1, 0, 0, 0, 101, 10000000), (unhex('{POOL}'), 101, 1, 0, 0, 0, 102, -4), \
             (unhex('{POOL}'), 101, 2, 0, 0, 1, 101, 1000000000), \
             (unhex('{POOL}'), 200, 1, 0, 0, 0, 101, 40000000)"
        ),
        format!(
            "INSERT INTO prices.price_usd_series (asset_kind, asset_code, issuer_address, bucket, close_usd) \
             VALUES ('credit', '{CODE}', '{ISSUER}', {day_a}, 0.5), \
             ('credit', '{CODE_B}', '{ISSUER}', {day_a}, 2.0)"
        ),
    ] {
        ch.query(&sql).execute().await.expect("seed rows");
    }

    let leg_a = PriceLeg {
        kind: "credit",
        code: CODE.to_string(),
        issuer: ISSUER.to_string(),
        contract: String::new(),
    };
    let ctx = |legs: Vec<PriceLeg>, decimals: Vec<Option<u32>>| PoolChartContext {
        price: PoolPriceContext { legs, fee_bps: 30 },
        pool_kind: domain::PoolKind::Soroban,
        leg_decimals: decimals,
    };
    let xlm = PriceLeg {
        kind: "native",
        code: "XLM".to_string(),
        issuer: String::new(),
        contract: String::new(),
    };
    let (from, to) = (Utc::now() - Duration::days(10), Utc::now());

    let mut buckets = fetch_soroban_volume_series(
        &ch,
        POOL,
        &ctx(vec![leg_a.clone(), xlm.clone()], vec![Some(7), Some(7)]),
        "1d",
        from,
        to,
    )
    .await
    .expect("volume series runs");
    buckets.sort_by_key(|b| b.bucket_ms);
    let volumes: Vec<Option<f64>> = buckets.iter().map(|b| b.volume).collect();
    // Day A: (2 + 1) × 0.5, the duplicate once and the deposit not at all.
    // Day B: a trade with no price in reach — a hole, never a partial sum.
    assert_eq!(volumes, vec![Some(1.5), None]);

    // A three-leg pool: 3 B × 2.0 for the trade that never touches leg A, then
    // (1 + 2) A × 0.5 — the A-for-B trade counted on A only, once.
    let leg_b = PriceLeg {
        kind: "credit",
        code: CODE_B.to_string(),
        issuer: ISSUER.to_string(),
        contract: String::new(),
    };
    let three = ctx(
        vec![leg_a.clone(), leg_b.clone(), xlm.clone()],
        vec![Some(7); 3],
    );
    let buckets = fetch_soroban_volume_series(&ch, POOL3, &three, "1d", from, to)
        .await
        .expect("volume series runs");
    let volumes: Vec<Option<f64>> = buckets.iter().map(|b| b.volume).collect();
    assert_eq!(volumes, vec![Some(7.5)]);

    // A traded leg without published decimals has no honest volume: the
    // bucket is a hole, never a partial sum.
    let b_unscaled = ctx(
        vec![leg_a.clone(), leg_b, xlm],
        vec![Some(7), None, Some(7)],
    );
    let buckets = fetch_soroban_volume_series(&ch, POOL3, &b_unscaled, "1d", from, to)
        .await
        .expect("volume series runs");
    let volumes: Vec<Option<f64>> = buckets.iter().map(|b| b.volume).collect();
    assert_eq!(volumes, vec![None]);
    let no_scale = ctx(
        vec![
            leg_a,
            PriceLeg {
                kind: "",
                code: String::new(),
                issuer: String::new(),
                contract: String::new(),
            },
        ],
        vec![None, Some(7)],
    );
    let mut buckets = fetch_soroban_volume_series(&ch, POOL, &no_scale, "1d", from, to)
        .await
        .expect("volume series runs");
    buckets.sort_by_key(|b| b.bucket_ms);
    let volumes: Vec<Option<f64>> = buckets.iter().map(|b| b.volume).collect();
    assert_eq!(volumes, vec![None, None]);

    base.query(&format!("DROP DATABASE IF EXISTS {DB}"))
        .execute()
        .await
        .expect("drop throwaway db");
    if created_prices {
        base.query("DROP TABLE IF EXISTS prices.price_usd_series")
            .execute()
            .await
            .expect("drop test prices table");
    } else {
        base.query(&format!(
            "ALTER TABLE prices.price_usd_series DELETE WHERE asset_code IN ('{CODE}', '{CODE_B}')"
        ))
        .execute()
        .await
        .expect("remove test prices rows");
    }
}

/// Two weeks of one classic and one soroban pool (task 0597). Both legs have a
/// close on each Monday only (A at 2.0, B at 1.0), so a Thursday state is 72 h
/// from its price and does not price.
///
/// - Week 1: two states on Monday, the second written twice, one on Thursday.
/// - Week 2: one state on Monday, one on Thursday. In the classic pool both
///   carry swaps, so Thursday's swap has no price.
///
/// A week shows Monday's last state. Its samples count the whole week, and one
/// unpriced swap leaves the week without a volume.
#[tokio::test]
async fn a_week_shows_its_last_state_that_prices() {
    const DB_W: &str = "api_test_0597_weekly_fallback";
    const CLASSIC: &str = "5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b";
    const SOROBAN: &str = "5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c";
    const CODE_A: &str = "TST0597A";
    const CODE_B: &str = "TST0597B";
    let Some(base) = crate::common::ch::test_client_from_env() else {
        eprintln!("CH_URL unset — skipping weekly fallback check");
        return;
    };
    let price_engine: Vec<String> = base
        .query("SELECT engine FROM system.tables WHERE database = 'prices' AND name = 'price_usd_series'")
        .fetch_all()
        .await
        .expect("read system.tables");
    if price_engine.iter().any(|e| e != "MergeTree") {
        eprintln!("prices.price_usd_series is a real view here — skipping");
        return;
    }
    let created_prices = price_engine.is_empty();
    for sql in [
        "CREATE DATABASE IF NOT EXISTS prices",
        "CREATE TABLE IF NOT EXISTS prices.price_usd_series (asset_kind String, asset_code String, \
         issuer_address String, contract_address String, bucket DateTime, close_usd Decimal(38, 14)) \
         ENGINE = MergeTree ORDER BY (asset_kind, asset_code, issuer_address, bucket)",
        "ALTER TABLE prices.price_usd_series ADD COLUMN IF NOT EXISTS contract_address String AFTER issuer_address",
    ] {
        base.query(sql).execute().await.expect("prices table");
    }
    base.query(&format!("DROP DATABASE IF EXISTS {DB_W}"))
        .execute()
        .await
        .expect("drop leftover throwaway db");
    base.query(&format!("CREATE DATABASE {DB_W}"))
        .execute()
        .await
        .expect("create throwaway db");
    let ch = base.clone().with_database(DB_W);
    db_clickhouse::apply_init_sql(&ch)
        .await
        .expect("apply init.sql");

    let week_1 = "toDateTime(toMonday(now()), 'UTC') - INTERVAL 21 DAY";
    let week_2 = "toDateTime(toMonday(now()), 'UTC') - INTERVAL 14 DAY";
    for sql in [
        "SYSTEM STOP MERGES liquidity_pool_snapshots".to_string(),
        "SYSTEM STOP MERGES pool_state_changes".to_string(),
        format!(
            "INSERT INTO ledgers (sequence, closed_at) VALUES \
             (100, {week_1} + INTERVAL 10 HOUR), (101, {week_1} + INTERVAL 12 HOUR), \
             (200, {week_1} + INTERVAL 82 HOUR), \
             (300, {week_2} + INTERVAL 10 HOUR), (400, {week_2} + INTERVAL 82 HOUR)"
        ),
        format!(
            "INSERT INTO liquidity_pool_snapshots \
             (pool_id, ledger_sequence, reserve_a, reserve_b, total_shares, gross_volume_a) VALUES \
             (unhex('{CLASSIC}'), 100, 5, 7, 1, 1), (unhex('{CLASSIC}'), 101, 10, 15, 1, 2), \
             (unhex('{CLASSIC}'), 200, 99, 99, 1, NULL), \
             (unhex('{CLASSIC}'), 300, 1, 1, 1, 1), (unhex('{CLASSIC}'), 400, 99, 99, 1, 1)"
        ),
        format!(
            "INSERT INTO liquidity_pool_snapshots \
             (pool_id, ledger_sequence, reserve_a, reserve_b, total_shares, gross_volume_a) VALUES \
             (unhex('{CLASSIC}'), 101, 10, 15, 1, 2)"
        ),
        format!(
            "INSERT INTO pool_state_changes (pool_id, ledger_sequence, reserves, plane_id) VALUES \
             (unhex('{SOROBAN}'), 100, [50000000, 70000000], 0), \
             (unhex('{SOROBAN}'), 101, [100000000, 150000000], 0), \
             (unhex('{SOROBAN}'), 200, [990000000, 990000000], 0), \
             (unhex('{SOROBAN}'), 300, [10000000, 10000000], 0), \
             (unhex('{SOROBAN}'), 400, [990000000, 990000000], 0)"
        ),
        format!(
            "INSERT INTO pool_state_changes (pool_id, ledger_sequence, reserves, plane_id) VALUES \
             (unhex('{SOROBAN}'), 101, [100000000, 150000000], 0)"
        ),
        format!(
            "INSERT INTO liquidity_pools (pool_id, fee_bps, last_updated_ledger, pool_kind, legs) VALUES \
             (unhex('{SOROBAN}'), 30, 1, 1, [201, 202])"
        ),
        format!(
            "INSERT INTO prices.price_usd_series (asset_kind, asset_code, issuer_address, bucket, close_usd) \
             VALUES ('credit', '{CODE_A}', '{ISSUER}', {week_1}, 2.0), \
             ('credit', '{CODE_B}', '{ISSUER}', {week_1}, 1.0), \
             ('credit', '{CODE_A}', '{ISSUER}', {week_2}, 2.0), \
             ('credit', '{CODE_B}', '{ISSUER}', {week_2}, 1.0)"
        ),
    ] {
        ch.query(&sql).execute().await.expect("seed rows");
    }

    let leg = |code: &str| PriceLeg {
        kind: "credit",
        code: code.to_string(),
        issuer: ISSUER.to_string(),
        contract: String::new(),
    };
    let ctx = |pool_kind| PoolChartContext {
        price: PoolPriceContext {
            legs: vec![leg(CODE_A), leg(CODE_B)],
            fee_bps: 30,
        },
        pool_kind,
        leg_decimals: vec![Some(7), Some(7)],
    };
    // (tvl, volume, samples) per point.
    let chart = async |pool, kind, interval| {
        let points = fetch_pool_chart(
            &ch,
            pool,
            &ctx(kind),
            interval,
            Utc::now() - Duration::days(35),
            Utc::now(),
        )
        .await
        .expect("chart runs");
        points
            .into_iter()
            .map(|p| (p.tvl, p.volume, p.samples_in_bucket))
            .collect::<Vec<_>>()
    };
    let usd = |s: &str| Some(s.to_string());

    // Week 1: 10 A × 2 + 15 B × 1, not Thursday's 99s and not Monday's first
    // state. Volume (1 + 2) A × 2; Thursday had no swap.
    assert_eq!(
        chart(CLASSIC, domain::PoolKind::Classic, "1w").await,
        vec![(usd("35.00"), usd("6.00"), 3), (usd("3.00"), None, 2)]
    );
    assert_eq!(
        chart(SOROBAN, domain::PoolKind::Soroban, "1w").await,
        vec![(usd("35.00"), None, 3), (usd("3.00"), None, 2)]
    );
    // A day has no earlier day to fall back to: each Thursday stays unpriced.
    assert_eq!(
        chart(CLASSIC, domain::PoolKind::Classic, "1d").await,
        vec![
            (usd("35.00"), usd("6.00"), 2),
            (None, None, 1),
            (usd("3.00"), usd("2.00"), 1),
            (None, None, 1),
        ]
    );
    assert_eq!(
        chart(SOROBAN, domain::PoolKind::Soroban, "1d").await,
        vec![
            (usd("35.00"), None, 2),
            (None, None, 1),
            (usd("3.00"), None, 1),
            (None, None, 1),
        ]
    );

    base.query(&format!("DROP DATABASE IF EXISTS {DB_W}"))
        .execute()
        .await
        .expect("drop throwaway db");
    if created_prices {
        base.query("DROP TABLE IF EXISTS prices.price_usd_series")
            .execute()
            .await
            .expect("drop test prices table");
    } else {
        base.query(&format!(
            "ALTER TABLE prices.price_usd_series DELETE WHERE asset_code IN ('{CODE_A}', '{CODE_B}')"
        ))
        .execute()
        .await
        .expect("remove test prices rows");
    }
}
