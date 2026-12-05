import type { Pool, PoolClient } from 'pg';

export async function withInbox<T>(
  pool: Pool,
  consumer: string,
  eventId: string,
  fn: (client: PoolClient) => Promise<T>
): Promise<{ processed: boolean; result?: T }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const insert = await client.query(
      `INSERT INTO inbox (consumer, event_id) VALUES ($1, $2)
       ON CONFLICT (consumer, event_id) DO NOTHING
       RETURNING event_id`,
      [consumer, eventId]
    );
    if (insert.rowCount === 0) {
      await client.query('COMMIT');
      return { processed: false };
    }
    const result = await fn(client);
    await client.query('COMMIT');
    return { processed: true, result };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
