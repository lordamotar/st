import pg from 'pg';

const { DB_PORT = '5432', DB_NAME = 'st', APP_DB_PASSWORD } = process.env;

// Тип date отдаём строкой "ГГГГ-ММ-ДД", иначе JS сдвигает дату по часовому поясу.
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);

// Бэкенд работает только под ограниченным пользователем st_app, не под st_admin.
export const pool = new pg.Pool({
  host: process.env.DB_HOST ?? '127.0.0.1',
  port: Number(DB_PORT),
  database: DB_NAME,
  user: 'st_app',
  password: APP_DB_PASSWORD,
});

// Транзакция от имени сотрудника: без app.user_id база не покажет ни одного заказа.
// userId = null для публичных запросов (каталог сайта).
export async function withUser<T>(userId: number | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (userId !== null) await c.query("SELECT set_config('app.user_id', $1, true)", [String(userId)]);
    const result = await fn(c);
    await c.query('COMMIT');
    return result;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
