import Fastify, { type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { withUser } from './db.ts';

// Права доступа здесь не дублируются: их проверяет база (RLS и функции в db/init).
// Бэкенд только узнаёт, кто вошёл, и передаёт это базе через app.user_id.

const { SESSION_SECRET } = process.env;
if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
  throw new Error('Заполните SESSION_SECRET в файле .env (не короче 32 символов)');
}
const SESSION_DAYS = 14;

const app = Fastify({ logger: true });
await app.register(cookie, { secret: SESSION_SECRET });
await app.register(staticFiles, { root: fileURLToPath(new URL('../public', import.meta.url)) });

const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

// Ошибки из базы (RAISE EXCEPTION, проверки) написаны для человека — показываем их как есть.
const DB_USER_ERRORS: Record<string, number> = {
  P0001: 400, '23514': 400, '22P02': 400, '22007': 400, '22008': 400, '23502': 400, '42501': 403,
};
app.setErrorHandler((e: any, req, reply) => {
  if (e.code === '23505') return reply.code(400).send({ error: 'Такое значение уже занято (логин, телефон или название)' });
  // Отказ RLS или прав на таблицу приходит от Postgres по-английски
  if (e.code === '42501' && /row-level security|permission denied/.test(e.message)) {
    return reply.code(403).send({ error: 'Нет прав на это действие' });
  }
  if (DB_USER_ERRORS[e.code]) return reply.code(DB_USER_ERRORS[e.code]).send({ error: e.message });
  if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.message });
  req.log.error(e);
  return reply.code(500).send({ error: 'Ошибка сервера' });
});

// ---------- Вход ----------
// Cookie хранит "id.срок", подписана SESSION_SECRET. Уволенный сотрудник теряет доступ сразу:
// база перестаёт показывать ему данные, а /api/me отвечает 401.
function userId(req: FastifyRequest): number {
  const raw = req.cookies.sid ? req.unsignCookie(req.cookies.sid) : null;
  const [id, exp] = raw?.valid ? raw.value!.split('.').map(Number) : [];
  if (!id || !(exp > Date.now())) throw httpError(401, 'Войдите в систему');
  return id;
}

// Запрос от имени вошедшего сотрудника
const q = (req: FastifyRequest, sql: string, params: unknown[] = []) =>
  withUser(userId(req), async (c) => (await c.query(sql, params)).rows);

// shortcut: счётчик неудачных входов в памяти, сбрасывается при перезапуске; для нескольких серверов нужен общий (Redis/база).
const loginFails = new Map<string, { n: number; until: number }>();

const str = { type: 'string' } as const;
const int = { type: 'integer' } as const;

app.post('/api/login', {
  schema: { body: { type: 'object', required: ['login', 'password'], properties: { login: str, password: str } } },
}, async (req, reply) => {
  const { login, password } = req.body as { login: string; password: string };
  const now = Date.now();
  const f = loginFails.get(req.ip);
  if (f && f.until > now && f.n >= 10) return reply.code(429).send({ error: 'Слишком много попыток. Подождите 15 минут' });

  const [{ id }] = await withUser(null, async (c) => (await c.query('SELECT check_login($1, $2) AS id', [login, password])).rows);
  if (!id) {
    loginFails.set(req.ip, { n: (f && f.until > now ? f.n : 0) + 1, until: now + 15 * 60_000 });
    return reply.code(401).send({ error: 'Неверный логин или пароль' });
  }
  loginFails.delete(req.ip);
  reply.setCookie('sid', `${id}.${now + SESSION_DAYS * 86_400_000}`, {
    signed: true, httpOnly: true, sameSite: 'strict', secure: 'auto', path: '/', maxAge: SESSION_DAYS * 86_400,
  });
  return { ok: true };
});

app.post('/api/logout', async (_req, reply) => {
  reply.clearCookie('sid', { path: '/' });
  return { ok: true };
});

app.get('/api/me', async (req, reply) => {
  const [me] = await q(req, `SELECT u.id, u.full_name, u.role, u.city_id, c.name AS city
                             FROM current_app_user() u LEFT JOIN cities c ON c.id = u.city_id`);
  if (!me?.id) {
    reply.clearCookie('sid', { path: '/' });
    throw httpError(401, 'Сотрудник отключён');
  }
  return me;
});

// ---------- Справочники ----------
app.get('/api/dicts', async (req) => withUser(userId(req), async (c) => ({
  cities: (await c.query('SELECT id, name FROM cities WHERE active ORDER BY name')).rows,
  sources: (await c.query('SELECT id, name FROM sources WHERE active ORDER BY name')).rows,
  payment_methods: (await c.query('SELECT id, name FROM payment_methods WHERE active ORDER BY name')).rows,
  users: (await c.query('SELECT id, full_name, role, city_id FROM users WHERE active ORDER BY full_name')).rows,
})));

// ---------- Заказы ----------
// Менеджеру база сама отдаст только заказы его города.
app.get('/api/orders', async (req) => {
  const { from, to } = req.query as { from?: string; to?: string };
  return q(req, `SELECT * FROM v_orders
                 WHERE order_date BETWEEN coalesce($1::date, current_date - 30) AND coalesce($2::date, current_date)
                    OR status = 'pending_approval'
                 ORDER BY id DESC`, [from || null, to || null]);
});

app.get('/api/orders/:id/items', async (req) =>
  q(req, `SELECT product, variant, sku, qty, list_price, sale_price, revenue, unit_cost, margin
          FROM v_sales_lines WHERE order_id = $1 ORDER BY order_item_id`, [(req.params as any).id]));

app.post('/api/orders', {
  schema: {
    body: {
      type: 'object',
      required: ['phone', 'first_name', 'source_id', 'payment_method_id', 'items'],
      properties: {
        phone: str, first_name: str, last_name: str, source_id: int, payment_method_id: int,
        order_date: str, comment: str, city_id: int, manager_id: int,
        items: {
          type: 'array', minItems: 1,
          items: { type: 'object', required: ['variant_id', 'qty'], properties: { variant_id: int, qty: int, sale_price: { type: 'number' } } },
        },
      },
    },
  },
}, async (req) => {
  const b = req.body as any;
  const [row] = await q(req, 'SELECT create_order($1, $2, $3, $4, $5, $6::jsonb, coalesce($7::date, current_date), $8, $9, $10) AS id', [
    b.phone, b.first_name, b.last_name ?? null, b.source_id, b.payment_method_id, JSON.stringify(b.items),
    b.order_date || null, b.comment ?? null, b.city_id ?? null, b.manager_id ?? null,
  ]);
  return row;
});

app.post('/api/orders/:id/cancel', {
  schema: { body: { type: 'object', required: ['reason'], properties: { reason: str } } },
}, async (req) => {
  await q(req, 'SELECT cancel_order($1, $2)', [(req.params as any).id, (req.body as any).reason]);
  return { ok: true };
});

app.post('/api/orders/:id/approve', async (req) => {
  await q(req, 'SELECT approve_order($1)', [(req.params as any).id]);
  return { ok: true };
});

// ---------- Остатки ----------
app.get('/api/stock', async (req) => q(req, 'SELECT * FROM v_stock_total ORDER BY product, variant'));

app.get('/api/stock/:cityId', async (req) =>
  q(req, `SELECT variant_id, product, variant, sku, retail_price, qty FROM v_stock
          WHERE city_id = $1 AND qty > 0 ORDER BY product, variant`, [(req.params as any).cityId]));

// ---------- Отчёты за месяц ----------
// Менеджер получит только свой город, а маржа у него будет пустой (это решает база).
app.get('/api/reports', async (req) => {
  const month = (req.query as any).month || null;
  const where = `WHERE month = date_trunc('month', coalesce($1::date, current_date))`;
  return withUser(userId(req), async (c) => ({
    summary: (await c.query(`SELECT * FROM v_summary_month ${where} ORDER BY revenue DESC`, [month])).rows,
    managers: (await c.query(`SELECT * FROM v_manager_month ${where} ORDER BY revenue DESC`, [month])).rows,
    sources: (await c.query(`SELECT * FROM v_sources_month ${where} ORDER BY revenue DESC`, [month])).rows,
    top: (await c.query(`SELECT * FROM v_top_variants_month ${where} ORDER BY revenue DESC LIMIT 20`, [month])).rows,
  }));
});

// ---------- Сотрудники (только руководитель: база не даст менеджеру ничего изменить) ----------
app.get('/api/users', async (req) =>
  q(req, `SELECT u.id, u.full_name, u.phone, u.role, u.city_id, c.name AS city, u.active, l.login
          FROM users u LEFT JOIN cities c ON c.id = u.city_id LEFT JOIN user_logins l ON l.user_id = u.id
          ORDER BY u.active DESC, u.full_name`));

const loginBody = { login: str, password: str };

app.post('/api/users', {
  schema: {
    body: {
      type: 'object', required: ['full_name', 'role', 'login', 'password'],
      properties: { full_name: str, phone: str, role: { enum: ['owner', 'manager'] }, city_id: int, ...loginBody },
    },
  },
}, async (req) => {
  const b = req.body as any;
  return withUser(userId(req), async (c) => {
    const { rows: [u] } = await c.query(
      'INSERT INTO users (full_name, phone, role, city_id) VALUES ($1, $2, $3, $4) RETURNING id',
      [b.full_name.trim(), b.phone || null, b.role, b.role === 'manager' ? b.city_id ?? null : null]);
    await c.query('SELECT set_login($1, $2, $3)', [u.id, b.login, b.password]);
    return u;
  });
});

app.post('/api/users/:id/login', {
  schema: { body: { type: 'object', required: ['login', 'password'], properties: loginBody } },
}, async (req) => {
  const b = req.body as any;
  await q(req, 'SELECT set_login($1, $2, $3)', [(req.params as any).id, b.login, b.password]);
  return { ok: true };
});

app.post('/api/users/:id/active', {
  schema: { body: { type: 'object', required: ['active'], properties: { active: { type: 'boolean' } } } },
}, async (req) => {
  const rows = await q(req, 'UPDATE users SET active = $2 WHERE id = $1 RETURNING id', [(req.params as any).id, (req.body as any).active]);
  if (!rows.length) throw httpError(403, 'Действие доступно только руководителю');
  return { ok: true };
});

// ---------- Сайт (публично) ----------
app.get('/health', async () => withUser(null, async (c) => (await c.query('SELECT 1 AS ok')).rows[0]));

app.get('/api/catalog', async () => withUser(null, async (c) => (await c.query('SELECT * FROM v_catalog')).rows));

await app.listen({ port: Number(process.env.PORT ?? 3000), host: '127.0.0.1' });
