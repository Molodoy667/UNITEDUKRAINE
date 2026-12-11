import { MusicProviderError } from './zapi-provider.js';

// The same MySQL database as the game/site; transactional reservations bound all workers.
// No source metadata, signed URLs, request headers or API keys are written to this ledger.
export class MysqlMusicCreditLedger {
  constructor(pool, { dailyBudget = 100 } = {}) {
    if (!pool?.getConnection || !Number.isSafeInteger(dailyBudget) || dailyBudget < 1 || dailyBudget > 100000) {
      throw new MusicProviderError('invalid_credit_budget', 503);
    }
    this.pool = pool; this.dailyBudget = dailyBudget;
  }
  async reserve({ id, provider, operation, expectedCost }) {
    if (expectedCost !== 1 || provider !== 'zapi-soundcloud' || !['search','track','download'].includes(operation)) {
      throw new MusicProviderError('invalid_credit_reservation', 500);
    }
    const db = await this.pool.getConnection();
    try {
      await db.beginTransaction();
      // An exclusive upsert avoids INSERT IGNORE's duplicate-key shared-lock upgrade deadlocks.
      await db.execute('INSERT INTO music_api_budget(provider,budget_day,spent,reserved) VALUES(?,UTC_DATE(),0,0) ON DUPLICATE KEY UPDATE reserved=reserved', [provider]);
      const [rows] = await db.execute('SELECT spent,reserved,DATE_FORMAT(budget_day,\'%Y-%m-%d\') day FROM music_api_budget WHERE provider=? AND budget_day=UTC_DATE() FOR UPDATE', [provider]);
      const row = rows[0];
      if (!row || Number(row.spent) + Number(row.reserved) + expectedCost > this.dailyBudget) throw new MusicProviderError('music_daily_budget_exhausted', 429);
      await db.execute('UPDATE music_api_budget SET reserved=reserved+? WHERE provider=? AND budget_day=?', [expectedCost, provider, row.day]);
      await db.execute('INSERT INTO music_api_calls(id,provider,operation,budget_day,reserved_cost,state) VALUES(?,?,?,?,?,\'pending\')', [id,provider,operation,row.day,expectedCost]);
      await db.commit(); return { id, provider, day: row.day };
    } catch (error) { await db.rollback(); throw error; } finally { db.release(); }
  }
  async settle(ticket, { httpStatus, cost, uncertain, requestId }) {
    if (!Number.isSafeInteger(cost) || cost < 0 || cost > 100000) throw new MusicProviderError('invalid_credit_cost', 500);
    const db = await this.pool.getConnection();
    try {
      await db.beginTransaction();
      // Lock the day before its call, consistently with reserve, to avoid lock-order inversions.
      await db.execute('SELECT spent FROM music_api_budget WHERE provider=? AND budget_day=? FOR UPDATE', [ticket.provider,ticket.day]);
      const [rows] = await db.execute('SELECT reserved_cost,state FROM music_api_calls WHERE id=? AND provider=? AND budget_day=? FOR UPDATE', [ticket.id,ticket.provider,ticket.day]);
      const row = rows[0]; if (!row) throw new MusicProviderError('credit_reservation_missing', 500);
      if (row.state !== 'pending') { await db.commit(); return; }
      const safeId = /^[a-zA-Z0-9_-]{1,100}$/.test(requestId ?? '') ? requestId : null;
      await db.execute('UPDATE music_api_calls SET http_status=?,charged_cost=?,uncertain=?,request_id=?,state=\'settled\',finished_at=UTC_TIMESTAMP() WHERE id=?', [httpStatus,cost,uncertain?1:0,safeId,ticket.id]);
      await db.execute('UPDATE music_api_budget SET reserved=reserved-?,spent=spent+? WHERE provider=? AND budget_day=?', [Number(row.reserved_cost),cost,ticket.provider,ticket.day]);
      await db.commit();
    } catch (error) { await db.rollback(); throw error; } finally { db.release(); }
  }
  // Interrupted workers leave a conservative reservation; never automatically refund uncertain calls.
}
