import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import multipart from '@fastify/multipart';
import { fileURLToPath } from 'node:url';
import { randomInt, randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { withUser } from './db.ts';
import { registerSite, resetSiteCache } from './site/site.ts';
import { botUsername, findChats, findLinkChat, sendTelegram, startSecurityAlerts, tgStatus } from './security.ts';

// Права доступа здесь не дублируются: их проверяет база (RLS и функции в db/init).
// Бэкенд только узнаёт, кто вошёл, и передаёт это базе через app.user_id.

const { SESSION_SECRET } = process.env;
if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
  throw new Error('Заполните SESSION_SECRET в файле .env (не короче 32 символов)');
}
const SESSION_DAYS = 14;

// За nginx/Caddy/Cloudflare настоящий адрес посетителя — в X-Forwarded-For. Без доверия к посреднику журнал
// и блокировка подбора паролей видели бы один адрес у всех. Значение «1», «true» или «loopback» — посредник
// на этом же сервере (127.0.0.1/::1). Иначе укажите адрес или подсеть посредника (напр. адрес Cloudflare).
// Важно: число (hop count) в этой версии Fastify не срабатывает, поэтому «1» трактуем как loopback.
const TRUST_PROXY = ['1', 'true', 'loopback'].includes(process.env.TRUST_PROXY ?? '')
  ? 'loopback'
  : process.env.TRUST_PROXY || false;
const app = Fastify({ logger: true, trustProxy: TRUST_PROXY });
await app.register(cookie, { secret: SESSION_SECRET });
// Программа для сотрудников — /crm/, публичный сайт — всё остальное (src/site)
await app.register(staticFiles, { root: fileURLToPath(new URL('../public', import.meta.url)), prefix: '/crm/' });
await app.register(staticFiles, {
  root: fileURLToPath(new URL('../site', import.meta.url)), prefix: '/assets/', decorateReply: false, maxAge: '7d', immutable: true,
});

// Фото товаров лежат в папке media/ рядом с проектом (в GitHub не попадают, в бэкап базы тоже — копируйте папку отдельно).
const MEDIA_DIR = fileURLToPath(new URL('../../media', import.meta.url));
mkdirSync(MEDIA_DIR, { recursive: true });
await app.register(staticFiles, {
  root: MEDIA_DIR, prefix: '/media/', decorateReply: false,
  setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
});
await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
await registerSite(app);
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

// Ошибки из базы (RAISE EXCEPTION, проверки) написаны для человека — показываем их как есть.
const DB_USER_ERRORS: Record<string, number> = {
  P0001: 400, '23514': 400, '22P02': 400, '22007': 400, '22008': 400, '23502': 400, '42501': 403,
};
app.setErrorHandler((e: any, req, reply) => {
  if (e.code === '23505') return reply.code(400).send({ error: 'Такое значение уже занято (логин, телефон, название, артикул или адрес страницы)' });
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
// Cookie хранит "id.срок.момент входа", подписана SESSION_SECRET. Уволенный сотрудник теряет доступ сразу:
// база перестаёт показывать ему данные, а /api/me отвечает 401.
function session(req: FastifyRequest) {
  const raw = req.cookies.sid ? req.unsignCookie(req.cookies.sid) : null;
  const [id, exp, since] = raw?.valid ? raw.value!.split('.').map(Number) : [];
  // Входы до появления «момента входа» считаем начатыми за SESSION_DAYS до срока
  return id && exp > Date.now() ? { id, since: since || exp - SESSION_DAYS * 86_400_000 } : null;
}
function userId(req: FastifyRequest): number {
  const s = session(req);
  if (!s) throw httpError(401, 'Войдите в систему');
  return s.id;
}
const startSession = (reply: FastifyReply, id: number, since: number) =>
  reply.setCookie('sid', `${id}.${Date.now() + SESSION_DAYS * 86_400_000}.${since}`, {
    signed: true, httpOnly: true, sameSite: 'strict', secure: 'auto', path: '/', maxAge: SESSION_DAYS * 86_400,
  });

// После смены или сброса пароля прежние входы сотрудника недействительны. Заявки и отзывы с сайта — без входа.
app.addHook('preHandler', async (req, reply) => {
  if (!req.url.startsWith('/api/') || req.url.startsWith('/api/login') || req.url.startsWith('/api/logout')) return;
  if (req.method === 'POST' && /^\/api\/(leads|reviews)\/?(\?|$)/.test(req.url)) return;
  const s = session(req);
  if (!s) return; // без входа — ответит сам маршрут (401)
  const [{ ok }] = await withUser(null, async (c) => (await c.query('SELECT session_ok($1, $2) AS ok', [s.id, s.since])).rows);
  if (!ok) {
    reply.clearCookie('sid', { path: '/' });
    return reply.code(401).send({ error: 'Пароль изменён или доступ отключён — войдите заново' });
  }
});

// Запрос от имени вошедшего сотрудника
const q = (req: FastifyRequest, sql: string, params: unknown[] = []) =>
  withUser(userId(req), async (c) => (await c.query(sql, params)).rows);

// shortcut: счётчик неудачных входов в памяти, сбрасывается при перезапуске; для нескольких серверов нужен общий (Redis/база).
const loginFails = new Map<string, { n: number; until: number }>();

const str = { type: 'string' } as const;
const nstrS = { type: ['string', 'null'] } as const;
const int = { type: 'integer' } as const;

// Вход, выход и неудачные попытки — в журнал действий (с адресом и браузером)
const logEvent = (id: number | null, action: string, req: FastifyRequest, extra: object = {}) =>
  withUser(null, (c) => c.query('SELECT log_event($1, $2, $3)', [id, action,
    JSON.stringify({ ip: req.ip, ua: String(req.headers['user-agent'] ?? '').slice(0, 200), ...extra })])).catch((e) => req.log.error(e));

// Токен бота безопасности для серверных отправок (2FA-коды). Читается без входа через SECURITY DEFINER.
const securityToken = async (): Promise<string | null> => {
  const [s] = await withUser(null, async (c) => (await c.query('SELECT tg_token FROM security_tg()')).rows);
  return s?.tg_token ?? null;
};

app.post('/api/login', {
  schema: { body: { type: 'object', required: ['login', 'password'], properties: { login: str, password: str } } },
}, async (req, reply) => {
  const { login, password } = req.body as { login: string; password: string };
  const now = Date.now();
  const f = loginFails.get(req.ip);
  if (f && f.until > now && f.n >= 5) return reply.code(429).send({ error: 'Слишком много попыток. Подождите 15 минут' });

  const [{ id }] = await withUser(null, async (c) => (await c.query('SELECT check_login($1, $2) AS id', [login, password])).rows);
  await logEvent(id, id ? 'LOGIN' : 'LOGIN_FAILED', req, id ? {} : { login: String(login).slice(0, 60) });
  if (!id) {
    loginFails.set(req.ip, { n: (f && f.until > now ? f.n : 0) + 1, until: now + 15 * 60_000 });
    return reply.code(401).send({ error: 'Неверный логин или пароль' });
  }
  loginFails.delete(req.ip);
  // Двухфакторный вход: если у сотрудника привязан Telegram — шлём код и ждём его, сессию пока не выдаём
  const [{ tf }] = await withUser(null, async (c) => (await c.query('SELECT twofa_issue($1) AS tf', [id])).rows);
  if (tf) {
    const token = await securityToken();
    if (!token) return reply.code(503).send({ error: 'Вход через Telegram настроен, но бот недоступен. Обратитесь к руководителю' });
    const st = await sendTelegram(token, tf.chat, `🔐 Код для входа: <b>${tf.code}</b>\nДействует 5 минут. Если это не вы — смените пароль.`);
    if (!st.ok) return reply.code(502).send({ error: 'Не удалось отправить код в Telegram, попробуйте ещё раз' });
    reply.setCookie('sid_2fa', `${id}.${now + 5 * 60_000}`, { signed: true, httpOnly: true, sameSite: 'strict', secure: 'auto', path: '/', maxAge: 300 });
    return { twofa: true };
  }
  startSession(reply, id, now);
  return { ok: true };
});

// Второй шаг входа: код из Telegram. Доказательство, что пароль уже проверен, — подписанная cookie sid_2fa
app.post('/api/login/2fa', {
  schema: { body: { type: 'object', required: ['code'], properties: { code: str } } },
}, async (req, reply) => {
  const raw = req.cookies.sid_2fa ? req.unsignCookie(req.cookies.sid_2fa) : null;
  const [id, exp] = raw?.valid ? raw.value!.split('.').map(Number) : [];
  if (!id || !(exp > Date.now())) return reply.code(401).send({ error: 'Время подтверждения истекло, войдите заново' });
  const [{ ok }] = await withUser(null, async (c) => (await c.query('SELECT twofa_check($1, $2) AS ok', [id, (req.body as any).code])).rows);
  await logEvent(id, ok ? 'LOGIN_2FA' : 'LOGIN_2FA_FAILED', req);
  if (!ok) return reply.code(401).send({ error: 'Неверный или просроченный код' });
  reply.clearCookie('sid_2fa', { path: '/' });
  startSession(reply, id, Date.now());
  return { ok: true };
});

app.post('/api/logout', async (req, reply) => {
  const s = session(req);
  if (s) await logEvent(s.id, 'LOGOUT', req);
  reply.clearCookie('sid', { path: '/' });
  return { ok: true };
});

app.get('/api/me', async (req, reply) => {
  const [me] = await q(req, `SELECT u.id, u.full_name, u.phone, u.role, u.city_id, c.name AS city, u.orders_scope, u.stock_cities,
                                    u.perms, u.must_change_password, l.login, has_twofa(u.id) AS twofa,
                                    (SELECT site_name FROM v_site_settings) AS site_name
                             FROM current_app_user() u LEFT JOIN cities c ON c.id = u.city_id
                             LEFT JOIN LATERAL (SELECT login FROM user_logins WHERE user_id = u.id) l ON true`);
  if (!me?.id) {
    reply.clearCookie('sid', { path: '/' });
    throw httpError(401, 'Сотрудник отключён');
  }
  return me;
});

// ---------- Мой профиль ----------
app.post('/api/me/profile', {
  schema: { body: { type: 'object', required: ['full_name'], properties: { full_name: str, phone: nstrS } } },
}, async (req) => {
  const b = req.body as any;
  await q(req, 'SELECT update_my_profile($1, $2)', [b.full_name, b.phone ?? null]);
  return { ok: true };
});

// Смена своего пароля: текущий вход продолжается с новым «моментом входа», остальные входы этого сотрудника закрываются
app.post('/api/me/password', {
  schema: { body: { type: 'object', required: ['old_password', 'new_password'], properties: { old_password: str, new_password: str } } },
}, async (req, reply) => {
  const b = req.body as any;
  const id = userId(req);
  const [{ at }] = await q(req, 'SELECT change_my_password($1, $2) AS at', [b.old_password, b.new_password]);
  startSession(reply, id, Number(at));
  return { ok: true };
});

// ---------- Двухфакторный вход через Telegram (настраивает сам сотрудник) ----------
// Шаг 1: выдать код-связку и имя бота, куда его отправить
app.post('/api/me/2fa/start', async (req) => {
  const [{ code }] = await q(req, 'SELECT twofa_begin_link() AS code');
  const token = await securityToken();
  return { code, bot: token ? await botUsername(token) : null };
});
// Шаг 2: найти сообщение сотрудника боту по коду-связке и привязать его чат
app.post('/api/me/2fa/confirm', async (req) => {
  const [{ code }] = await q(req, 'SELECT twofa_pending_link() AS code');
  if (!code) throw httpError(400, 'Сначала нажмите «Настроить» и отправьте код боту');
  const token = await securityToken();
  if (!token) throw httpError(503, 'Бот недоступен: обратитесь к руководителю');
  const chat = await findLinkChat(token, code);
  if (!chat) throw httpError(400, 'Не нашли ваше сообщение боту. Отправьте код боту и нажмите «Проверить» ещё раз');
  await q(req, 'SELECT twofa_confirm_link($1)', [chat]);
  return { ok: true };
});
app.post('/api/me/2fa/off', async (req) => {
  await q(req, 'SELECT twofa_disable_self()');
  return { ok: true };
});

// ---------- Справочники ----------
app.get('/api/dicts', async (req) => withUser(userId(req), async (c) => ({
  cities: (await c.query('SELECT id, name FROM cities WHERE active ORDER BY name')).rows,
  sources: (await c.query('SELECT id, name FROM sources WHERE active ORDER BY name')).rows,
  payment_methods: (await c.query('SELECT id, name FROM payment_methods WHERE active ORDER BY name')).rows,
  delivery_methods: (await c.query('SELECT id, name FROM delivery_methods WHERE active ORDER BY id')).rows,
  regions: (await c.query('SELECT id, name, is_city FROM regions ORDER BY sort_order, name')).rows,
  // Подсказки для поля «Населённый пункт»; новые добавляются сами при оформлении заказа
  settlements: (await c.query('SELECT id, name, region_id FROM client_cities WHERE active AND region_id IS NOT NULL ORDER BY name')).rows,
  categories: (await c.query('SELECT id, name, slug FROM categories ORDER BY sort_order, name')).rows,
  // Список коллег нужен только руководителю (выбор ответственного); менеджер получает только себя
  users: (await c.query(`SELECT id, full_name, role, city_id FROM users
                         WHERE active AND (is_owner() OR id = current_app_user_id()) ORDER BY full_name`)).rows,
  discount_pct: Number((await c.query("SELECT setting_num('discount_approval_pct', 10) AS v")).rows[0].v),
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
      required: ['phone', 'first_name', 'source_id', 'payment_method_id', 'delivery_method_id', 'region_id', 'items'],
      properties: {
        phone: str, first_name: str, last_name: str, source_id: int, payment_method_id: int,
        delivery_method_id: int, region_id: int, settlement: str, lead_id: int,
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
  // Одна транзакция: заказ, доставка, адрес клиента и отметка в заявке сохраняются вместе или не сохраняются вовсе
  return withUser(userId(req), async (c) => {
    const { rows: [row] } = await c.query(
      'SELECT create_order($1, $2, $3, $4, $5, $6::jsonb, coalesce($7::date, current_date), $8, $9, $10) AS id', [
        b.phone, b.first_name, b.last_name ?? null, b.source_id, b.payment_method_id, JSON.stringify(b.items),
        b.order_date || null, b.comment ?? null, b.city_id ?? null, b.manager_id ?? null,
      ]);
    await c.query('UPDATE orders SET delivery_method_id = $2 WHERE id = $1', [row.id, b.delivery_method_id]);
    await c.query(`UPDATE clients SET region_id = $2, client_city_id = settlement_id($2, $3)
                   WHERE id = (SELECT client_id FROM orders WHERE id = $1)`, [row.id, b.region_id, b.settlement ?? null]);
    if (b.lead_id) {
      const done = await c.query(`UPDATE leads SET order_id = $2, status = 'done' WHERE id = $1 AND order_id IS NULL RETURNING id`, [b.lead_id, row.id]);
      if (!done.rowCount) throw httpError(400, 'По этой заявке заказ уже оформлен');
    }
    return row;
  });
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
// Остатки по всем городам + данные для каталога подбора в заказ (категория, цена, цвет, фото)
app.get('/api/stock', async (req) => q(req, `
  SELECT s.*, p.category_id, v.color_hex, coalesce(v.retail_price, p.retail_price) AS price,
         (SELECT jsonb_object_agg(c.id, jsonb_build_object('rrp', variant_rrp(v.id, c.id), 'price', variant_city_price(v.id, c.id)))
          FROM cities c) AS prices,
         coalesce((SELECT i.url FROM product_images i WHERE i.variant_id = v.id ORDER BY i.sort_order, i.id LIMIT 1),
                  (SELECT i.url FROM product_images i WHERE i.product_id = p.id
                   ORDER BY i.variant_id IS NOT NULL, i.sort_order, i.id LIMIT 1)) AS image
  FROM v_stock_total s
  JOIN product_variants v ON v.id = s.variant_id
  JOIN products p ON p.id = s.product_id
  ORDER BY s.product, v.sort_order, s.variant`));

// ---------- Клиент по телефону (автозаполнение в мастере заказа) ----------
// Клиенты: менеджер видит только своих (заведённых им или из видимых ему заказов) — решает база.
// Счётчики заказов и сумм тоже считаются только по видимым заказам.
const CLIENT_SELECT = `
  SELECT c.id, c.phone, c.first_name, c.last_name, c.created_at, s.name AS first_source,
         c.client_city_id, c.region_id, cc.name AS settlement, nullif(concat_ws(', ', cc.name, r.name), '') AS city, ci.name AS branch_city,
         u.full_name AS created_by_name,
         count(o.id) FILTER (WHERE o.status <> 'cancelled') AS orders,
         coalesce(sum(t.total) FILTER (WHERE o.status <> 'cancelled'), 0) AS spent,
         max(o.order_date) FILTER (WHERE o.status <> 'cancelled') AS last_order
  FROM clients c
  LEFT JOIN cities ci ON ci.id = c.city_id
  LEFT JOIN client_cities cc ON cc.id = c.client_city_id
  LEFT JOIN regions r ON r.id = c.region_id
  LEFT JOIN sources s ON s.id = c.first_source_id
  LEFT JOIN users u ON u.id = c.created_by
  LEFT JOIN orders o ON o.client_id = c.id
  LEFT JOIN LATERAL (SELECT sum(i.qty * i.sale_price) AS total FROM order_items i WHERE i.order_id = o.id) t ON true`;

app.get('/api/clients', async (req) => q(req, `${CLIENT_SELECT}
  GROUP BY c.id, ci.name, cc.name, r.name, s.name, u.full_name
  ORDER BY max(o.created_at) DESC NULLS LAST, c.id DESC`));

// Проверка номера при создании заказа: есть ли клиент в базе
app.get('/api/clients/by-phone', {
  schema: { querystring: { type: 'object', required: ['phone'], properties: { phone: str } } },
}, async (req) => {
  const [c] = await q(req, `${CLIENT_SELECT} WHERE c.phone = normalize_phone($1)
    GROUP BY c.id, ci.name, cc.name, r.name, s.name, u.full_name`, [(req.query as any).phone]);
  return c ?? null;
});

app.get('/api/clients/:id', async (req) => {
  const id = (req.params as any).id;
  return withUser(userId(req), async (c) => {
    const { rows: [client] } = await c.query(`${CLIENT_SELECT} WHERE c.id = $1 GROUP BY c.id, ci.name, cc.name, r.name, s.name, u.full_name`, [id]);
    if (!client) throw httpError(404, 'Клиент не найден или нет доступа');
    client.history = (await c.query('SELECT * FROM v_orders WHERE client_id = $1 ORDER BY id DESC', [id])).rows;
    return client;
  });
});

// Имя, фамилию и город правит сотрудник, которому виден клиент; телефон — только руководитель (проверяет база)
app.post('/api/clients/:id', {
  schema: {
    body: {
      type: 'object', required: ['first_name'],
      properties: { first_name: str, last_name: { type: ['string', 'null'] }, phone: str, region_id: { type: ['integer', 'null'] }, settlement: nstrS },
    },
  },
}, async (req) => {
  const b = req.body as any;
  if (!b.first_name.trim()) throw httpError(400, 'Укажите имя клиента');
  const rows = await q(req, `UPDATE clients SET first_name = $2, last_name = nullif(trim($3), ''), phone = coalesce($4, phone),
                               region_id = CASE WHEN $5 THEN $6 ELSE region_id END,
                               client_city_id = CASE WHEN $5 THEN settlement_id($6, $7) ELSE client_city_id END
                             WHERE id = $1 RETURNING id`,
    [(req.params as any).id, b.first_name.trim(), b.last_name ?? '', b.phone ?? null, 'region_id' in b, b.region_id ?? null, b.settlement ?? null]);
  if (!rows.length) throw httpError(404, 'Клиент не найден или нет доступа');
  return { ok: true };
});

// ---------- Справочники (меняет руководитель — проверяет база) ----------
// Имя таблицы берётся только из этого списка, из запроса — никогда
const REFS: Record<string, string> = {
  sources: 'sources', payment_methods: 'payment_methods', delivery_methods: 'delivery_methods', client_cities: 'client_cities',
};
const refTable = (req: FastifyRequest) => {
  const t = REFS[(req.params as any).kind];
  if (!t) throw httpError(404, 'Нет такого справочника');
  return t;
};

// У населённых пунктов есть область: без неё менеджер пункт не увидит
const isCities = (req: FastifyRequest) => (req.params as any).kind === 'client_cities';

app.get('/api/refs/:kind', async (req) =>
  q(req, `SELECT id, name, active${isCities(req) ? ', region_id' : ''} FROM ${refTable(req)} ORDER BY active DESC, name`));

app.post('/api/refs/:kind', {
  schema: { body: { type: 'object', required: ['name'], properties: { name: str, region_id: { type: ['integer', 'null'] } } } },
}, async (req) => {
  const b = req.body as any;
  const name = b.name.trim();
  if (!name) throw httpError(400, 'Укажите название');
  if (isCities(req)) {
    if (!b.region_id) throw httpError(400, 'Выберите область');
    const [row] = await q(req, 'INSERT INTO client_cities (name, region_id) VALUES ($1, $2) RETURNING id', [name, b.region_id]);
    return row;
  }
  const [row] = await q(req, `INSERT INTO ${refTable(req)} (name) VALUES ($1) RETURNING id`, [name]);
  return row;
});

app.post('/api/refs/:kind/:id', {
  schema: { body: { type: 'object', properties: { name: str, active: { type: 'boolean' } } } },
}, async (req) => {
  const b = req.body as any;
  if (b.name !== undefined && !b.name.trim()) throw httpError(400, 'Укажите название');
  const rows = await q(req, `UPDATE ${refTable(req)} SET name = coalesce($2, name), active = coalesce($3, active) WHERE id = $1 RETURNING id`,
    [(req.params as any).id, b.name?.trim() ?? null, b.active ?? null]);
  if (!rows.length) throw httpError(403, 'Действие доступно только руководителю');
  return { ok: true };
});

// ---------- Дашборд за период ----------
// Менеджер получит только свой город, а маржа у него будет пустой (это решает база).
const NOT_CANCELLED = "FILTER (WHERE status <> 'cancelled')";
app.get('/api/dashboard', {
  schema: {
    querystring: {
      type: 'object', required: ['from', 'to'],
      properties: { from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' }, city_id: int },
    },
  },
}, async (req) => {
  const { from, to, city_id } = req.query as { from: string; to: string; city_id?: number };
  const p = [from, to, city_id ?? null];
  const L = `WITH l AS (SELECT * FROM v_sales_lines
             WHERE order_date BETWEEN $1::date AND $2::date AND ($3::int IS NULL OR city_id = $3))`;
  return withUser(userId(req), async (c) => {
    const rows = async (sql: string) => (await c.query(sql, p)).rows;
    return {
      // Текущий период и такой же по длине предыдущий — для сравнения
      kpi: await rows(`
        WITH p(cur, f, t) AS (VALUES (true, $1::date, $2::date),
                                     (false, $1::date - ($2::date - $1::date + 1), $1::date - 1))
        SELECT p.cur,
               count(DISTINCT l.order_id) ${NOT_CANCELLED} AS orders,
               coalesce(sum(l.revenue) ${NOT_CANCELLED}, 0) AS revenue,
               coalesce(sum(l.qty) ${NOT_CANCELLED}, 0)::int AS qty,
               sum(l.margin) ${NOT_CANCELLED} AS margin,
               count(DISTINCT l.order_id) FILTER (WHERE status = 'cancelled') AS cancelled,
               coalesce(sum(l.revenue) FILTER (WHERE status = 'cancelled'), 0) AS cancelled_sum,
               count(DISTINCT l.order_id) FILTER (WHERE status = 'pending_approval') AS pending
        FROM p LEFT JOIN v_sales_lines l ON l.order_date BETWEEN p.f AND p.t AND ($3::int IS NULL OR l.city_id = $3)
        GROUP BY p.cur`),
      daily: await rows(`${L}
        SELECT order_date AS day, count(DISTINCT order_id) ${NOT_CANCELLED} AS orders,
               coalesce(sum(revenue) ${NOT_CANCELLED}, 0) AS revenue,
               count(DISTINCT order_id) FILTER (WHERE status = 'cancelled') AS cancelled
        FROM l GROUP BY 1 ORDER BY 1`),
      sources: await rows(`${L}
        SELECT source AS name, count(DISTINCT order_id) AS orders, sum(revenue) AS revenue
        FROM l WHERE status <> 'cancelled' GROUP BY 1 ORDER BY revenue DESC`),
      products: await rows(`${L}
        SELECT product || ' — ' || variant AS name, sku, count(DISTINCT order_id) AS orders,
               sum(qty)::int AS qty, sum(revenue) AS revenue, sum(margin) AS margin
        FROM l WHERE status <> 'cancelled' GROUP BY 1, 2 ORDER BY revenue DESC LIMIT 10`),
      cities: await rows(`${L}
        SELECT city AS name, count(DISTINCT order_id) ${NOT_CANCELLED} AS orders,
               coalesce(sum(revenue) ${NOT_CANCELLED}, 0) AS revenue, sum(margin) ${NOT_CANCELLED} AS margin,
               coalesce(sum(revenue) FILTER (WHERE status = 'cancelled'), 0) AS cancelled_sum
        FROM l GROUP BY 1 ORDER BY revenue DESC`),
      managers: await rows(`${L}
        SELECT manager AS name, city, count(DISTINCT order_id) AS total,
               count(DISTINCT order_id) ${NOT_CANCELLED} AS orders,
               count(DISTINCT order_id) FILTER (WHERE status = 'cancelled') AS cancelled,
               coalesce(sum(revenue) FILTER (WHERE status = 'cancelled'), 0) AS cancelled_sum,
               coalesce(sum(revenue) ${NOT_CANCELLED}, 0) AS revenue, sum(margin) ${NOT_CANCELLED} AS margin
        FROM l GROUP BY 1, 2 ORDER BY revenue DESC`),
    };
  });
});

// ---------- Товары (ассортимент) ----------
// Заводят руководитель и менеджеры. Цену после создания меняет только руководитель, закуп виден только ему (решает база).
const nstr = { type: ['string', 'null'] } as const;
const nint = { type: ['integer', 'null'], minimum: 1 } as const;
const bool = { type: 'boolean' } as const;
const PRODUCT_PROPS = {
  name: str, slug: str, category_id: int, retail_price: { type: 'number', minimum: 1 },
  short_description: nstr, description: nstr, attributes: { type: 'object', additionalProperties: str },
  width_cm: nint, depth_cm: nint, height_cm: nint, model_glb_url: nstr, model_usdz_url: nstr,
  published: bool, active: bool, sort_order: int, seo_title: nstr, seo_description: nstr,
  // Казахская версия сайта; пусто — сайт покажет русский текст
  name_kk: nstr, short_description_kk: nstr, description_kk: nstr, attributes_kk: { type: 'object', additionalProperties: str },
  seo_title_kk: nstr, seo_description_kk: nstr,
  // Предзаказ: off / always (всегда) / no_stock (когда цвета нет ни в одном салоне)
  preorder: { enum: ['off', 'always', 'no_stock'] }, preorder_date: { type: ['string', 'null'], format: 'date' },
  preorder_note: nstr, preorder_note_kk: nstr,
};
const VARIANT_PROPS = {
  sku: str, name: str, name_kk: nstr, color_hex: nstr, retail_price: { type: ['number', 'null'], minimum: 1 }, active: bool, sort_order: int,
};
const COST = { type: ['number', 'null'], minimum: 0 };

// Только разрешённые колонки из тела запроса: [имена, значения]
function pick(body: Record<string, unknown>, props: object) {
  const cols = Object.keys(props).filter((k) => k in body);
  return [cols, cols.map((k) => (k.startsWith('attributes') ? JSON.stringify(body[k]) : body[k]))] as const;
}

async function setCost(c: import('pg').PoolClient, variantId: number, cost: unknown) {
  if (cost === undefined || cost === null || cost === '') return;
  await c.query(`INSERT INTO product_costs (variant_id, valid_from, cost) VALUES ($1, current_date, $2)
                 ON CONFLICT (variant_id, valid_from) DO UPDATE SET cost = EXCLUDED.cost`, [variantId, cost]);
}

app.get('/api/products', async (req) => q(req, `
  SELECT p.id, p.name, p.slug, p.category_id, c.name AS category, p.retail_price, p.published, p.active, p.preorder,
         (SELECT count(*) FROM product_variants v WHERE v.product_id = p.id AND v.active)::int AS variants,
         (SELECT i.url FROM product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.id LIMIT 1) AS image,
         (coalesce(p.short_description, '') <> '' OR coalesce(p.description, '') <> '') AS has_text,
         (SELECT coalesce(sum(m.qty), 0) FROM stock_movements m JOIN product_variants v ON v.id = m.variant_id
          WHERE v.product_id = p.id)::int AS stock
  FROM products p JOIN categories c ON c.id = p.category_id
  ORDER BY p.active DESC, c.sort_order, p.sort_order, p.name`));

app.get('/api/products/:id', async (req) => {
  const id = (req.params as any).id;
  return withUser(userId(req), async (c) => {
    const { rows: [product] } = await c.query('SELECT * FROM products WHERE id = $1', [id]);
    if (!product) throw httpError(404, 'Товар не найден');
    product.variants = (await c.query(`
      SELECT v.*, (SELECT pc.cost FROM product_costs pc WHERE pc.variant_id = v.id ORDER BY pc.valid_from DESC LIMIT 1) AS cost
      FROM product_variants v WHERE v.product_id = $1 ORDER BY v.sort_order, v.id`, [id])).rows;
    product.images = (await c.query(
      'SELECT id, variant_id, url, alt, sort_order FROM product_images WHERE product_id = $1 ORDER BY sort_order, id', [id])).rows;
    product.city_prices = (await c.query('SELECT city_id, price FROM product_city_prices WHERE product_id = $1', [id])).rows;
    product.promotions = (await c.query(`
      SELECT pr.id, pr.name, pr.starts_on, pr.ends_on, pr.discount_pct, pi.sale_price, ${PROMO_STATUS}
      FROM promotion_items pi JOIN promotions pr ON pr.id = pi.promotion_id
      WHERE pi.product_id = $1 AND pr.ends_on >= current_date ORDER BY pr.starts_on, pr.id`, [id])).rows;
    return product;
  });
});

app.post('/api/products', {
  schema: {
    body: {
      type: 'object', required: ['name', 'slug', 'category_id', 'retail_price', 'variants'],
      properties: {
        ...PRODUCT_PROPS,
        variants: { type: 'array', minItems: 1, items: { type: 'object', required: ['sku', 'name'], properties: { ...VARIANT_PROPS, cost: COST } } },
      },
    },
  },
}, async (req) => {
  const b = req.body as any;
  return withUser(userId(req), async (c) => {
    const [cols, vals] = pick(b, PRODUCT_PROPS);
    const { rows: [p] } = await c.query(
      `INSERT INTO products (${cols.join(', ')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING id`, vals);
    for (const v of b.variants) {
      const [vc, vv] = pick(v, VARIANT_PROPS);
      const { rows: [nv] } = await c.query(
        `INSERT INTO product_variants (product_id, ${vc.join(', ')}) VALUES ($1, ${vc.map((_, i) => '$' + (i + 2)).join(', ')}) RETURNING id`,
        [p.id, ...vv]);
      await setCost(c, nv.id, v.cost);
    }
    return p;
  });
});

app.post('/api/products/:id', { schema: { body: { type: 'object', properties: PRODUCT_PROPS } } }, async (req) => {
  const [cols, vals] = pick(req.body as any, PRODUCT_PROPS);
  if (!cols.length) return { ok: true };
  const rows = await q(req, `UPDATE products SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING id`,
    [(req.params as any).id, ...vals]);
  if (!rows.length) throw httpError(404, 'Товар не найден');
  return { ok: true };
});

// РРЦ по городам. Пустая цена — строка удаляется (действует базовая цена). Право «Товары» проверяет и база.
const PRICE = { type: ['number', 'null'], minimum: 1 };
const needProductsPerm = async (c: import('pg').PoolClient, msg: string) => {
  const { rows: [{ ok }] } = await c.query(`SELECT has_perm('products') AS ok`);
  if (!ok) throw httpError(403, msg);
};
app.post('/api/products/:id/prices', {
  schema: { body: { type: 'object', required: ['items'], additionalProperties: false, properties: {
    items: { type: 'array', items: { type: 'object', required: ['city_id'], additionalProperties: false, properties: { city_id: int, price: PRICE } } },
  } } },
}, async (req) => {
  const b = req.body as { items: { city_id: number; price?: number | null }[] };
  const id = (req.params as any).id;
  await withUser(userId(req), async (c) => {
    await needProductsPerm(c, 'Менять цены может руководитель или сотрудник с правом «Товары»');
    if (!(await c.query('SELECT 1 FROM products WHERE id = $1', [id])).rowCount) throw httpError(404, 'Товар не найден');
    for (const it of b.items) {
      if (it.price == null) await c.query('DELETE FROM product_city_prices WHERE product_id = $1 AND city_id = $2', [id, it.city_id]);
      else await c.query(`INSERT INTO product_city_prices (product_id, city_id, price) VALUES ($1, $2, $3)
                          ON CONFLICT (product_id, city_id) DO UPDATE SET price = EXCLUDED.price`, [id, it.city_id, it.price]);
    }
  });
  resetSiteCache();
  return { ok: true };
});

// ---------- Акции: товары, скидка (% от РРЦ или своя цена товара), даты, города ----------
const PROMO_STATUS = `CASE WHEN NOT pr.active THEN 'off' WHEN current_date < pr.starts_on THEN 'planned'
                           WHEN current_date > pr.ends_on THEN 'ended' ELSE 'running' END AS status`;
const PROMO_BODY = {
  type: 'object', required: ['name', 'starts_on', 'ends_on', 'items'], additionalProperties: false, properties: {
    name: { type: 'string', minLength: 1, maxLength: 100 },
    starts_on: { type: 'string', format: 'date' }, ends_on: { type: 'string', format: 'date' },
    discount_pct: { type: ['number', 'null'], exclusiveMinimum: 0, exclusiveMaximum: 100 },
    city_ids: { type: 'array', items: int }, active: bool,
    items: { type: 'array', minItems: 1, items: { type: 'object', required: ['product_id'], additionalProperties: false,
      properties: { product_id: int, sale_price: PRICE } } },
  },
};
type PromoBody = { name: string; starts_on: string; ends_on: string; discount_pct?: number | null; city_ids?: number[]; active?: boolean;
  items: { product_id: number; sale_price?: number | null }[] };

app.get('/api/promotions', async (req) => q(req, `
  SELECT pr.*, ${PROMO_STATUS}, (SELECT count(*) FROM promotion_items i WHERE i.promotion_id = pr.id)::int AS items
  FROM promotions pr ORDER BY pr.ends_on < current_date, pr.starts_on DESC, pr.id DESC`));

app.get('/api/promotions/:id', async (req) => withUser(userId(req), async (c) => {
  const id = (req.params as any).id;
  const { rows: [pr] } = await c.query(`SELECT pr.*, ${PROMO_STATUS} FROM promotions pr WHERE pr.id = $1`, [id]);
  if (!pr) throw httpError(404, 'Акция не найдена');
  pr.items = (await c.query(`SELECT i.product_id, i.sale_price, p.name, p.retail_price FROM promotion_items i
                             JOIN products p ON p.id = i.product_id WHERE i.promotion_id = $1 ORDER BY p.name`, [id])).rows;
  return pr;
}));

async function savePromo(req: FastifyRequest, id: number | null) {
  const b = req.body as PromoBody;
  if (b.ends_on < b.starts_on) throw httpError(400, 'Дата окончания раньше даты начала');
  if (b.discount_pct == null && b.items.some((i) => i.sale_price == null)) {
    throw httpError(400, 'Укажите скидку в % или цену по акции у каждого товара');
  }
  const ids = new Set(b.items.map((i) => i.product_id));
  if (ids.size !== b.items.length) throw httpError(400, 'Товар добавлен в акцию дважды');
  const vals = [b.name.trim(), b.starts_on, b.ends_on, b.discount_pct ?? null, b.city_ids ?? [], b.active ?? true];
  const promoId = await withUser(userId(req), async (c) => {
    await needProductsPerm(c, 'Акции ведёт руководитель или сотрудник с правом «Товары»');
    let pid = id;
    if (pid === null) {
      pid = (await c.query(`INSERT INTO promotions (name, starts_on, ends_on, discount_pct, city_ids, active)
                            VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, vals)).rows[0].id;
    } else {
      const { rowCount } = await c.query(`UPDATE promotions SET name = $2, starts_on = $3, ends_on = $4, discount_pct = $5, city_ids = $6, active = $7
                                          WHERE id = $1`, [pid, ...vals]);
      if (!rowCount) throw httpError(404, 'Акция не найдена');
      await c.query('DELETE FROM promotion_items WHERE promotion_id = $1', [pid]);
    }
    for (const it of b.items) {
      await c.query('INSERT INTO promotion_items (promotion_id, product_id, sale_price) VALUES ($1, $2, $3)', [pid, it.product_id, it.sale_price ?? null]);
    }
    return pid;
  });
  resetSiteCache();
  return { id: promoId };
}
app.post('/api/promotions', { schema: { body: PROMO_BODY } }, async (req) => savePromo(req, null));
app.post('/api/promotions/:id', { schema: { body: PROMO_BODY } }, async (req) => savePromo(req, Number((req.params as any).id)));
app.post('/api/promotions/:id/delete', async (req) => {
  await withUser(userId(req), async (c) => {
    await needProductsPerm(c, 'Акции ведёт руководитель или сотрудник с правом «Товары»');
    await c.query('DELETE FROM promotions WHERE id = $1', [(req.params as any).id]);
  });
  resetSiteCache();
  return { ok: true };
});

app.post('/api/products/:id/variants', {
  schema: { body: { type: 'object', required: ['sku', 'name'], properties: { ...VARIANT_PROPS, cost: COST } } },
}, async (req) => {
  const b = req.body as any;
  return withUser(userId(req), async (c) => {
    const [cols, vals] = pick(b, VARIANT_PROPS);
    const { rows: [v] } = await c.query(
      `INSERT INTO product_variants (product_id, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => '$' + (i + 2)).join(', ')}) RETURNING id`,
      [(req.params as any).id, ...vals]);
    await setCost(c, v.id, b.cost);
    return v;
  });
});

app.post('/api/variants/:id', {
  schema: { body: { type: 'object', properties: { ...VARIANT_PROPS, cost: COST } } },
}, async (req) => {
  const b = req.body as any;
  const id = (req.params as any).id;
  return withUser(userId(req), async (c) => {
    const [cols, vals] = pick(b, VARIANT_PROPS);
    if (cols.length) {
      const { rowCount } = await c.query(
        `UPDATE product_variants SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...vals]);
      if (!rowCount) throw httpError(404, 'Вариант не найден');
    }
    await setCost(c, Number(id), b.cost);
    return { ok: true };
  });
});

app.post('/api/categories', {
  schema: { body: { type: 'object', required: ['name', 'slug'], properties: { name: str, slug: str } } },
}, async (req) => {
  const b = req.body as any;
  const [row] = await q(req, `INSERT INTO categories (name, slug, sort_order)
                              VALUES ($1, $2, (SELECT coalesce(max(sort_order), 0) + 1 FROM categories)) RETURNING id`,
    [b.name.trim(), b.slug]);
  return row;
});

// ---------- Фото товаров ----------
// Любое фото сразу переводится в WebP: поворот по EXIF, не больше 2000 px по длинной стороне,
// данные камеры и геолокация удаляются. Оригинал не хранится. Имя файла случайное, тип задаём сами —
// из загрузки нельзя подложить страницу или скрипт, а «не картинку» sharp просто не прочитает.
app.post('/api/products/:id/images', async (req) => {
  userId(req);
  const variantId = (req.query as any).variant_id || null;
  const file = await req.file();
  if (!file) throw httpError(400, 'Выберите файл');
  if (!IMAGE_TYPES.has(file.mimetype)) { file.file.resume(); throw httpError(400, 'Можно загрузить только JPG, PNG или WebP'); }
  const tooBig = () => httpError(400, 'Файл больше 10 МБ');
  const buf = await file.toBuffer().catch((e) => { throw e.code === 'FST_REQ_FILE_TOO_LARGE' ? tooBig() : e; });
  if (file.file.truncated) throw tooBig(); // плагин может не отклонить, а обрезать большой файл
  const name = `${randomUUID()}.webp`;
  const path = join(MEDIA_DIR, name);
  try {
    await sharp(buf)
      .rotate()
      .resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toFile(path)
      .catch(() => { throw httpError(400, 'Файл повреждён или это не изображение'); });
    const [img] = await q(req, `
      INSERT INTO product_images (product_id, variant_id, url, alt, sort_order)
      VALUES ($1, $2, $3, (SELECT name FROM products WHERE id = $1),
              (SELECT coalesce(max(sort_order), -1) + 1 FROM product_images WHERE product_id = $1))
      RETURNING id, variant_id, url, sort_order`, [(req.params as any).id, variantId, '/media/' + name]);
    return img;
  } catch (e) {
    await unlink(path).catch(() => {});
    throw e;
  }
});

app.post('/api/images/:id/delete', async (req) => {
  const [img] = await q(req, 'DELETE FROM product_images WHERE id = $1 RETURNING url', [(req.params as any).id]);
  if (!img) throw httpError(404, 'Фото не найдено');
  if (img.url.startsWith('/media/')) await unlink(join(MEDIA_DIR, img.url.slice('/media/'.length).replace(/[\\/]/g, ''))).catch(() => {});
  return { ok: true };
});

app.post('/api/images/:id/main', async (req) => {
  const rows = await q(req, `UPDATE product_images SET sort_order = (
                               SELECT min(sort_order) - 1 FROM product_images
                               WHERE product_id = (SELECT product_id FROM product_images WHERE id = $1))
                             WHERE id = $1 RETURNING id`, [(req.params as any).id]);
  if (!rows.length) throw httpError(404, 'Фото не найдено');
  return { ok: true };
});

// ---------- Склад: списание, перемещение, инвентаризация (право «Склад» — проверяет база). Приход — в «Закупках» ----------
const posInt = { type: 'integer', minimum: 1 } as const;
// Списание, перемещение и инвентаризация — сразу по нескольким товарам, одной транзакцией:
// если хоть одна строка не проходит (например, не хватает остатка), не проводится ничего
const itemsOf = (qtyName: string, qtySchema: object) => ({
  type: 'array', minItems: 1, maxItems: 500,
  items: { type: 'object', required: ['variant_id', qtyName], properties: { variant_id: int, [qtyName]: qtySchema } },
});

app.post('/api/stock/writeoff', {
  schema: { body: { type: 'object', required: ['city_id', 'items', 'reason'], properties: { city_id: int, items: itemsOf('qty', posInt), reason: str } } },
}, async (req) => {
  const b = req.body as any;
  await withUser(userId(req), async (c) => {
    for (const it of b.items) await c.query('SELECT write_off($1, $2, $3, $4)', [b.city_id, it.variant_id, it.qty, b.reason]);
  });
  return { ok: true };
});

app.post('/api/stock/transfer', {
  schema: {
    body: {
      type: 'object', required: ['from_city_id', 'to_city_id', 'items'],
      properties: { from_city_id: int, to_city_id: int, items: itemsOf('qty', posInt), comment: str },
    },
  },
}, async (req) => {
  const b = req.body as any;
  await withUser(userId(req), async (c) => {
    for (const it of b.items) {
      await c.query('SELECT transfer_stock($1, $2, $3, $4, $5)', [b.from_city_id, b.to_city_id, it.variant_id, it.qty, b.comment || null]);
    }
  });
  return { ok: true };
});

app.post('/api/stock/count', {
  schema: {
    body: { type: 'object', required: ['city_id', 'items'], properties: { city_id: int, items: itemsOf('actual', { type: 'integer', minimum: 0 }), comment: str } },
  },
}, async (req) => {
  const b = req.body as any;
  const diffs: number[] = [];
  await withUser(userId(req), async (c) => {
    for (const it of b.items) {
      const { rows } = await c.query("SELECT set_stock_after_count($1, $2, $3, coalesce($4, 'Инвентаризация')) AS diff",
        [b.city_id, it.variant_id, it.actual, b.comment || null]);
      diffs.push(Number(rows[0].diff));
    }
  });
  return { changed: diffs.filter(Boolean).length, diff: diffs.reduce((a, x) => a + x, 0) };
});

// Журнал движений склада: видят все сотрудники
app.get('/api/movements', {
  schema: {
    querystring: {
      type: 'object', required: ['from', 'to'],
      properties: { from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' }, city_id: int },
    },
  },
}, async (req) => {
  const { from, to, city_id } = req.query as any;
  return q(req, `
    SELECT m.id, m.moved_at, m.type, m.qty, m.comment, c.name AS city, p.name AS product, v.name AS variant, v.sku,
           u.full_name AS user_name, m.purchase_id
    FROM stock_movements m
    JOIN cities c ON c.id = m.city_id
    JOIN product_variants v ON v.id = m.variant_id
    JOIN products p ON p.id = v.product_id
    LEFT JOIN users u ON u.id = m.created_by
    WHERE m.moved_at >= $1::date AND m.moved_at < $2::date + 1 AND ($3::int IS NULL OR m.city_id = $3)
    ORDER BY m.id DESC LIMIT 1000`, [from, to, city_id ?? null]);
});

// ---------- Сотрудники (только руководитель: база не даст менеджеру ничего изменить) ----------
app.get('/api/users', async (req) =>
  q(req, `SELECT u.id, u.full_name, u.phone, u.role, u.city_id, c.name AS city, u.active, l.login,
                 u.orders_scope, u.stock_cities, u.perms, u.must_change_password, has_twofa(u.id) AS twofa
          FROM users u LEFT JOIN cities c ON c.id = u.city_id LEFT JOIN user_logins l ON l.user_id = u.id
          WHERE is_owner() OR u.id = current_app_user_id()
          ORDER BY u.active DESC, u.full_name`));

const loginBody = { login: str, password: str };
// stock_cities — города, чьи остатки менеджер видит кроме своего (свой виден всегда)
const PERMS = ['products', 'stock', 'discounts', 'reviews', 'site', 'branches', 'refs'];
const scopeBody = {
  orders_scope: { enum: ['own', 'city', 'all'] },
  stock_cities: { type: 'array', items: int, uniqueItems: true },
  perms: { type: 'array', items: { enum: PERMS }, uniqueItems: true },
};

// Уровни доступа менеджера (менять может только руководитель — проверяет база)
app.post('/api/users/:id/access', {
  schema: { body: { type: 'object', required: ['orders_scope', 'stock_cities'], properties: scopeBody } },
}, async (req) => {
  const b = req.body as any;
  const rows = await q(req, 'UPDATE users SET orders_scope = $2, stock_cities = $3, perms = coalesce($4::text[], perms) WHERE id = $1 RETURNING id',
    [(req.params as any).id, b.orders_scope, b.stock_cities, b.perms ?? null]);
  if (!rows.length) throw httpError(403, 'Действие доступно только руководителю');
  return { ok: true };
});

app.post('/api/users', {
  schema: {
    body: {
      type: 'object', required: ['full_name', 'role', 'login', 'password'],
      properties: { full_name: str, phone: str, role: { enum: ['owner', 'admin', 'manager'] }, city_id: int, ...loginBody, ...scopeBody },
    },
  },
}, async (req) => {
  const b = req.body as any;
  return withUser(userId(req), async (c) => {
    const { rows: [u] } = await c.query(
      `INSERT INTO users (full_name, phone, role, city_id, orders_scope, stock_cities, perms)
       VALUES ($1, $2, $3, $4, coalesce($5, 'own'), coalesce($6::int[], '{}'), coalesce($7::text[], '{}')) RETURNING id`,
      [b.full_name.trim(), b.phone || null, b.role, b.role === 'manager' ? b.city_id ?? null : null,
        b.orders_scope ?? null, b.stock_cities ?? null, b.role === 'manager' ? b.perms ?? null : null]);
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

// Сброс пароля: сервер придумывает временный пароль, руководитель передаёт его сотруднику.
// При входе с ним сотрудник обязан задать свой; прежние входы сотрудника закрываются.
const TEMP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // без похожих l/1, o/0
app.post('/api/users/:id/reset-password', async (req) => {
  const password = Array.from({ length: 10 }, () => TEMP_ALPHABET[randomInt(TEMP_ALPHABET.length)]).join('');
  await q(req, 'SELECT reset_password($1, $2)', [(req.params as any).id, password]);
  return { password };
});

// Сброс 2FA сотруднику (потерян Telegram) — только руководитель (проверяет база)
app.post('/api/users/:id/2fa-reset', async (req) => {
  await q(req, 'SELECT twofa_reset($1)', [(req.params as any).id]);
  return { ok: true };
});

app.post('/api/users/:id/active', {
  schema: { body: { type: 'object', required: ['active'], properties: { active: { type: 'boolean' } } } },
}, async (req) => {
  const rows = await q(req, 'UPDATE users SET active = $2 WHERE id = $1 RETURNING id', [(req.params as any).id, (req.body as any).active]);
  if (!rows.length) throw httpError(403, 'Действие доступно только руководителю');
  return { ok: true };
});

// ---------- Закупки (право «Закупки» — проверяет база) ----------
const dateS = { type: ['string', 'null'], format: 'date' } as const;
const purchaseBody = {
  type: 'object', required: ['supplier_id', 'items'],
  properties: {
    supplier_id: int, doc_number: nstrS, doc_date: dateS, expected_date: dateS, comment: nstrS,
    status: { enum: ['draft', 'ordered'] },
    items: {
      type: 'array', maxItems: 2000,
      items: { type: 'object', required: ['variant_id', 'city_id', 'qty', 'cost'],
        properties: { variant_id: int, city_id: int, qty: { type: 'integer', minimum: 1 }, cost: { type: 'number', minimum: 0 } } },
    },
  },
} as const;

app.get('/api/purchases', {
  schema: { querystring: { type: 'object', properties: { status: { enum: ['draft', 'ordered', 'received', 'cancelled'] }, supplier_id: int, from: dateS, to: dateS } } },
}, async (req) => {
  const { status, supplier_id, from, to } = req.query as any;
  return q(req, `SELECT * FROM v_purchases
                 WHERE ($1::text IS NULL OR status = $1) AND ($2::int IS NULL OR supplier_id = $2)
                   AND ($3::date IS NULL OR doc_date >= $3) AND ($4::date IS NULL OR doc_date <= $4)
                 ORDER BY (status IN ('draft', 'ordered')) DESC, doc_date DESC, id DESC LIMIT 500`,
  [status ?? null, supplier_id ?? null, from ?? null, to ?? null]);
});

// Последняя цена закупа по каждому товару — подставляется в новую накладную.
// Из проведённых приходов; руководителю ещё и из цен закупа, заданных вручную (их видит только он).
app.get('/api/purchases/last-costs', async (req) => q(req, `
  SELECT DISTINCT ON (variant_id) variant_id, cost FROM (
    SELECT i.variant_id, i.cost, p.doc_date AS d, 1 AS pri FROM purchase_items i JOIN purchases p ON p.id = i.purchase_id WHERE p.status = 'received'
    UNION ALL
    SELECT variant_id, cost, valid_from, 0 FROM product_costs) x
  ORDER BY variant_id, d DESC, pri DESC`));

app.get('/api/purchases/:id', async (req) => {
  const id = (req.params as any).id;
  return withUser(userId(req), async (c) => {
    const { rows: [head] } = await c.query('SELECT * FROM v_purchases WHERE id = $1', [id]);
    if (!head) throw httpError(404, 'Приход не найден или нет права «Закупки»');
    const { rows: items } = await c.query(`
      SELECT i.variant_id, i.city_id, i.qty, i.cost, i.prev_cost, c.name AS city, p.name AS product, v.name AS variant, v.sku
      FROM purchase_items i JOIN product_variants v ON v.id = i.variant_id JOIN products p ON p.id = v.product_id
      JOIN cities c ON c.id = i.city_id
      WHERE i.purchase_id = $1 ORDER BY p.name, v.sort_order, v.id, c.name`, [id]);
    const { rows: payments } = await c.query('SELECT id, paid_on, amount, comment FROM supplier_payments WHERE purchase_id = $1 ORDER BY paid_on', [id]);
    return { ...head, items, payments };
  });
});

app.post('/api/purchases', { schema: { body: purchaseBody } }, async (req) => {
  const [{ id }] = await q(req, 'SELECT purchase_save(NULL, $1) AS id', [JSON.stringify(req.body)]);
  return { id };
});
app.post('/api/purchases/:id', { schema: { body: purchaseBody } }, async (req) => {
  await q(req, 'SELECT purchase_save($1, $2)', [(req.params as any).id, JSON.stringify(req.body)]);
  return { ok: true };
});
app.post('/api/purchases/:id/receive', async (req) => {
  await q(req, 'SELECT purchase_receive($1)', [(req.params as any).id]);
  return { ok: true };
});
app.post('/api/purchases/:id/cancel', {
  schema: { body: { type: 'object', required: ['reason'], properties: { reason: str } } },
}, async (req) => {
  await q(req, 'SELECT purchase_cancel($1, $2)', [(req.params as any).id, (req.body as any).reason]);
  return { ok: true };
});

// Что заказано и едет — без цен, для всех сотрудников (колонка «В пути» на складе)
app.get('/api/in-transit', async (req) => q(req, 'SELECT * FROM v_in_transit'));

const supplierBody = { name: str, phone: nstrS, contact: nstrS, comment: nstrS, active: { type: 'boolean' } };
app.get('/api/suppliers', async (req) => q(req, 'SELECT * FROM v_supplier_balance ORDER BY active DESC, name'));
app.post('/api/suppliers', { schema: { body: { type: 'object', required: ['name'], properties: supplierBody } } }, async (req) => {
  const b = req.body as any;
  const [row] = await q(req, 'INSERT INTO suppliers (name, phone, contact, comment) VALUES ($1, $2, $3, $4) RETURNING id',
    [b.name.trim(), b.phone || null, b.contact || null, b.comment || null]);
  return row;
});
app.post('/api/suppliers/:id', { schema: { body: { type: 'object', properties: supplierBody } } }, async (req) => {
  const b = req.body as any;
  const cols = Object.keys(supplierBody).filter((k) => k in b);
  if (!cols.length) return { ok: true };
  const rows = await q(req, `UPDATE suppliers SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING id`,
    [(req.params as any).id, ...cols.map((k) => (typeof b[k] === 'string' ? b[k].trim() || null : b[k]))]);
  if (!rows.length) throw httpError(403, 'Поставщик не найден или нет права «Закупки»');
  return { ok: true };
});

app.get('/api/supplier-payments', {
  schema: { querystring: { type: 'object', properties: { supplier_id: int } } },
}, async (req) => q(req, `
  SELECT sp.id, sp.supplier_id, s.name AS supplier, sp.paid_on, sp.amount, sp.purchase_id, p.doc_number, sp.comment,
         u.full_name AS created_by_name, sp.created_at
  FROM supplier_payments sp JOIN suppliers s ON s.id = sp.supplier_id
  LEFT JOIN purchases p ON p.id = sp.purchase_id LEFT JOIN users u ON u.id = sp.created_by
  WHERE $1::int IS NULL OR sp.supplier_id = $1
  ORDER BY sp.paid_on DESC, sp.id DESC LIMIT 500`, [(req.query as any).supplier_id ?? null]));
app.post('/api/supplier-payments', {
  schema: { body: { type: 'object', required: ['supplier_id', 'amount'],
    properties: { supplier_id: int, amount: { type: 'number', exclusiveMinimum: 0 }, paid_on: dateS, purchase_id: { type: ['integer', 'null'] }, comment: nstrS } } },
}, async (req) => {
  const b = req.body as any;
  if (b.purchase_id) {
    const [p] = await q(req, 'SELECT supplier_id FROM purchases WHERE id = $1', [b.purchase_id]);
    if (!p || p.supplier_id !== b.supplier_id) throw httpError(400, 'Приход относится к другому поставщику');
  }
  const [row] = await q(req, `INSERT INTO supplier_payments (supplier_id, amount, paid_on, purchase_id, comment)
                              VALUES ($1, $2, coalesce($3::date, current_date), $4, $5) RETURNING id`,
  [b.supplier_id, b.amount, b.paid_on ?? null, b.purchase_id ?? null, b.comment || null]);
  return row;
});
app.post('/api/supplier-payments/:id/delete', async (req) => {
  const rows = await q(req, 'DELETE FROM supplier_payments WHERE id = $1 RETURNING id', [(req.params as any).id]);
  if (!rows.length) throw httpError(403, 'Оплата не найдена или нет права «Закупки»');
  return { ok: true };
});

// ---------- Безопасность: Telegram, обзор входов (только руководитель) ----------
async function ownerOnly(req: FastifyRequest) {
  const [{ ok }] = await q(req, 'SELECT is_owner() AS ok');
  if (!ok) throw httpError(403, 'Раздел «Безопасность» доступен только руководителю');
}
const maskToken = (t: string | null) => (t ? `${t.split(':')[0]}:••••${t.slice(-4)}` : null);

app.get('/api/security/settings', async (req) => {
  await ownerOnly(req);
  const [s] = await q(req, 'SELECT tg_token, tg_chat_id, alerts, updated_at FROM security_settings');
  return { tg_token: maskToken(s.tg_token), tg_chat_id: s.tg_chat_id, alerts: s.alerts, updated_at: s.updated_at, status: tgStatus };
});

// tg_token: строка — заменить, null — убрать, нет поля — не трогать
app.post('/api/security/settings', {
  schema: { body: { type: 'object', properties: {
    tg_token: { type: ['string', 'null'], maxLength: 100 }, tg_chat_id: { type: ['string', 'null'], maxLength: 40 },
    alerts: { type: 'object', additionalProperties: false, properties: { bruteforce: { type: 'boolean' }, new_ip: { type: 'boolean' }, accounts: { type: 'boolean' } } },
  } } },
}, async (req) => {
  await ownerOnly(req);
  const b = req.body as any;
  const sets: string[] = [];
  const vals: unknown[] = [];
  const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if ('tg_token' in b) set('tg_token', b.tg_token?.trim() || null);
  if ('tg_chat_id' in b) set('tg_chat_id', b.tg_chat_id?.trim() || null);
  if (b.alerts) set('alerts', JSON.stringify(b.alerts));
  if (!sets.length) return { ok: true };
  await q(req, `UPDATE security_settings SET ${sets.join(', ')}`, vals).catch((e) => {
    if (e.code === '23514') throw httpError(400, /tg_token/.test(e.message) ? 'Токен бота выглядит не так: 123456789:AA… (его выдаёт @BotFather)' : 'ID чата — число (у групп с минусом) или @имя_канала');
    throw e;
  });
  return { ok: true };
});

// Найти чаты, которые писали боту: токен из формы или уже сохранённый
app.post('/api/security/telegram/chats', {
  schema: { body: { type: 'object', properties: { tg_token: { type: ['string', 'null'], maxLength: 100 } } } },
}, async (req) => {
  await ownerOnly(req);
  let token = (req.body as any)?.tg_token?.trim();
  if (!token) [{ tg_token: token }] = await q(req, 'SELECT tg_token FROM security_settings');
  if (!token) throw httpError(400, 'Сначала вставьте токен бота');
  return findChats(token);
});

app.post('/api/security/telegram/test', async (req) => {
  await ownerOnly(req);
  const [s] = await q(req, 'SELECT tg_token, tg_chat_id FROM security_settings');
  if (!s.tg_token || !s.tg_chat_id) throw httpError(400, 'Сначала сохраните токен бота и ID чата');
  const st = await sendTelegram(s.tg_token, s.tg_chat_id, `✅ <b>Оповещения подключены</b>
Сюда будут приходить сообщения о попытках подбора пароля, входах с новых адресов и изменениях доступов сотрудников.`);
  if (!st.ok) throw httpError(400, `Telegram не принял сообщение: ${st.error}. Проверьте, что вы написали боту (или добавили его в группу) и ID чата верный.`);
  return { ok: true };
});

// Обзор: неудачные входы по адресам за неделю, последние входы, заблокированные сейчас адреса
app.get('/api/security/overview', async (req) => {
  await ownerOnly(req);
  const failed = await q(req, `
    SELECT new_data->>'ip' AS ip, count(*)::int AS n, max(at) AS last_at,
           array_agg(DISTINCT new_data->>'login') FILTER (WHERE new_data->>'login' IS NOT NULL) AS logins
    FROM audit_log WHERE table_name = 'session' AND action = 'LOGIN_FAILED' AND at > now() - interval '7 days'
    GROUP BY 1 ORDER BY 2 DESC, 3 DESC LIMIT 50`);
  const logins = await q(req, `
    SELECT a.at, u.full_name, u.role, a.new_data->>'ip' AS ip, a.new_data->>'ua' AS ua
    FROM audit_log a LEFT JOIN users u ON u.id = a.app_user_id
    WHERE a.table_name = 'session' AND a.action = 'LOGIN' ORDER BY a.id DESC LIMIT 30`);
  const now = Date.now();
  const blocked = [...loginFails].filter(([, f]) => f.n >= 5 && f.until > now).map(([ip, f]) => ({ ip, until: new Date(f.until).toISOString(), n: f.n }));
  return { failed, logins, blocked };
});

app.post('/api/security/unblock', {
  schema: { body: { type: 'object', required: ['ip'], properties: { ip: { type: 'string', maxLength: 60 } } } },
}, async (req) => {
  await ownerOnly(req);
  loginFails.delete((req.body as any).ip);
  return { ok: true };
});

// ---------- Журнал действий (только руководитель — проверяет база) ----------
app.get('/api/audit', {
  schema: { querystring: { type: 'object', required: ['from', 'to'], properties: {
    from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' }, user_id: int, table: { type: 'string', maxLength: 40 },
    row_id: { type: 'string', maxLength: 40 } } } },
}, async (req) => {
  const { from, to, user_id, table, row_id } = req.query as any;
  return q(req, `
    SELECT a.id, a.at, a.app_user_id, u.full_name AS user_name, a.table_name, a.row_id, a.action, a.old_data, a.new_data
    FROM audit_log a LEFT JOIN users u ON u.id = a.app_user_id
    WHERE a.at >= $1::date AND a.at < $2::date + 1
      AND ($3::int IS NULL OR a.app_user_id = $3) AND ($4::text IS NULL OR a.table_name = $4) AND ($5::text IS NULL OR a.row_id = $5)
    ORDER BY a.id DESC LIMIT 1000`, [from, to, user_id ?? null, table ?? null, row_id ?? null]);
});

// ---------- Заявки с сайта ----------
// Кто какие заявки видит, решает база (can_see_lead): руководитель — все, менеджер — своего города.
app.get('/api/leads', async (req) => q(req, `
  SELECT l.id, l.created_at, l.name, l.phone, l.message, l.lang, l.page, l.utm, l.status, l.comment, l.updated_at,
         c.name AS city, l.city_id, p.name AS product, p.slug AS product_slug, v.name AS variant, v.sku, u.full_name AS manager,
         l.variant_id, l.order_id, l.preorder
  FROM leads l
  LEFT JOIN cities c ON c.id = l.city_id
  LEFT JOIN products p ON p.id = l.product_id
  LEFT JOIN product_variants v ON v.id = l.variant_id
  LEFT JOIN users u ON u.id = l.manager_id
  ORDER BY (l.status = 'new') DESC, l.created_at DESC
  LIMIT 500`));

// Счётчик новых заявок в меню
app.get('/api/leads/new-count', async (req) => (await q(req, "SELECT count(*)::int AS n FROM leads WHERE status = 'new'"))[0]);

app.post('/api/leads/:id', {
  schema: { body: { type: 'object', properties: { status: { enum: ['new', 'in_work', 'done', 'rejected'] }, comment: nstrS } } },
}, async (req) => {
  const b = req.body as any;
  const rows = await q(req, 'UPDATE leads SET status = coalesce($2::lead_status, status), comment = coalesce($3, comment) WHERE id = $1 RETURNING id',
    [(req.params as any).id, b.status ?? null, b.comment ?? null]);
  if (!rows.length) throw httpError(404, 'Заявка не найдена');
  return { ok: true };
});

// ---------- Отзывы о товарах: видят все сотрудники, публикует руководитель (проверяет база) ----------
// POST /api/reviews (без входа) — новый отзыв с сайта, см. site.ts
app.get('/api/reviews', async (req) => q(req, `
  SELECT r.id, r.created_at, r.name, r.rating, r.body, r.lang, r.status, r.moderated_at,
         p.name AS product, p.slug AS product_slug, u.full_name AS moderator
  FROM reviews r
  JOIN products p ON p.id = r.product_id
  LEFT JOIN users u ON u.id = r.moderated_by
  ORDER BY (r.status = 'new') DESC, r.created_at DESC
  LIMIT 1000`));

app.get('/api/reviews/new-count', async (req) => (await q(req, "SELECT count(*)::int AS n FROM reviews WHERE status = 'new'"))[0]);

app.post('/api/reviews/:id', {
  schema: { body: { type: 'object', required: ['status'], properties: { status: { enum: ['new', 'approved', 'rejected'] } } } },
}, async (req) => {
  const rows = await q(req, 'UPDATE reviews SET status = $2 WHERE id = $1 RETURNING id', [(req.params as any).id, (req.body as any).status]);
  if (!rows.length) throw httpError(403, 'Отзыв не найден или публиковать отзывы может только руководитель');
  return { ok: true };
});

app.post('/api/reviews/:id/delete', async (req) => {
  const rows = await q(req, 'DELETE FROM reviews WHERE id = $1 RETURNING id', [(req.params as any).id]);
  if (!rows.length) throw httpError(403, 'Отзыв не найден или удалять отзывы может только руководитель');
  return { ok: true };
});

// ---------- Филиалы и содержимое сайта (меняет руководитель — проверяет база) ----------
// Имя таблицы и колонок — только из этого списка. required — что нужно при создании, del — можно удалять.
const SITE_INFO: Record<string, { cols: string[]; extra?: string; order: string; required?: string[]; del?: boolean }> = {
  cities: {
    cols: ['name', 'active', 'on_site', 'slug', 'name_kk', 'name_in', 'name_kk_in', 'address', 'address_kk', 'phone',
      'whatsapp', 'opening_hours', 'lat', 'lng', 'map_url', 'tg_chat_id'],
    // Сколько товара на складе: выключить филиал с остатками база не даст
    extra: '(SELECT coalesce(sum(m.qty), 0) FROM stock_movements m WHERE m.city_id = cities.id)::int AS stock',
    order: 'active DESC, id', required: ['name'],
  },
  categories: { cols: ['name', 'name_kk', 'intro', 'intro_kk'], order: 'sort_order, name' },
  pages: {
    cols: ['slug', 'title', 'title_kk', 'body', 'body_kk', 'seo_title', 'seo_title_kk', 'seo_description', 'seo_description_kk',
      'published', 'in_footer', 'sort_order'],
    extra: 'system', order: 'sort_order, id', required: ['slug', 'title'], del: true,
  },
  faq: {
    cols: ['page_id', 'question', 'answer', 'question_kk', 'answer_kk', 'published', 'sort_order'],
    order: 'page_id NULLS FIRST, sort_order, id', required: ['question', 'answer'], del: true,
  },
  // Файл слайда загружается отдельно: POST /api/slides/:id/media
  slides: {
    cols: ['title', 'title_kk', 'text', 'text_kk', 'button_text', 'button_text_kk', 'link', 'published', 'sort_order'],
    extra: 'media_url, media_type', order: 'sort_order, id', required: ['title'], del: true,
  },
};
const siteInfo = (req: FastifyRequest) => {
  const kind = (req.params as any).kind;
  if (!Object.hasOwn(SITE_INFO, kind)) throw httpError(404, 'Нет такого раздела');
  return [kind, SITE_INFO[kind]] as const;
};
// Пустая строка = пусто в базе; значения только простых типов
const siteValues = (body: Record<string, unknown>, cols: string[]) => cols.map((k) => {
  const v = body[k];
  if (v !== null && !['string', 'number', 'boolean'].includes(typeof v)) throw httpError(400, `Неверное значение поля ${k}`);
  return typeof v === 'string' && !v.trim() ? null : v;
});
app.get('/api/site-info/:kind', async (req) => {
  const [kind, t] = siteInfo(req);
  return q(req, `SELECT id, ${t.cols.join(', ')}${t.extra ? ', ' + t.extra : ''} FROM ${kind} ORDER BY ${t.order}`);
});
app.post('/api/site-info/:kind', async (req) => {
  const [kind, t] = siteInfo(req);
  if (!t.required) throw httpError(404, 'Здесь нельзя добавлять');
  const body = (req.body ?? {}) as Record<string, unknown>;
  // Пустые поля не передаём: у колонки останется значение по умолчанию
  const all = t.cols.filter((k) => k in body);
  const allVals = siteValues(body, all);
  const cols = all.filter((_, i) => allVals[i] != null);
  const vals = allVals.filter((v) => v != null);
  if (t.required.some((k) => !cols.includes(k))) throw httpError(400, 'Заполните обязательные поля');
  const [row] = await q(req, `INSERT INTO ${kind} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, vals);
  return row;
});
app.post('/api/site-info/:kind/:id', async (req) => {
  const [kind, t] = siteInfo(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const cols = t.cols.filter((k) => k in body);
  if (!cols.length) return { ok: true };
  const rows = await q(req, `UPDATE ${kind} SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING id`,
    [(req.params as any).id, ...siteValues(body, cols)]);
  if (!rows.length) throw httpError(403, 'Нет прав на это действие');
  return { ok: true };
});
app.post('/api/site-info/:kind/:id/delete', async (req) => {
  const [kind, t] = siteInfo(req);
  if (!t.del) throw httpError(404, 'Здесь нельзя удалять');
  const rows = await q(req, `DELETE FROM ${kind} WHERE id = $1 RETURNING id${kind === 'slides' ? ', media_url' : ''}`, [(req.params as any).id]);
  if (!rows.length) throw httpError(403, 'Нет прав на это действие');
  await removeMedia(rows[0].media_url);
  return { ok: true };
});

// ---------- Фото или видео слайда (право «Сайт» — проверяет база) ----------
// Общие настройки сайта: заглушка и Google Tag Manager. Менять может право «Сайт» (проверяет база).
app.get('/api/site-settings', async (req) => (await q(req, 'SELECT maintenance, gtm_id, site_name, price_city_id, updated_at FROM site_settings'))[0]);
app.post('/api/site-settings', {
  schema: { body: { type: 'object', additionalProperties: false, properties: {
    maintenance: { type: 'boolean' }, gtm_id: { type: ['string', 'null'], maxLength: 5000 },
    site_name: { type: ['string', 'null'], maxLength: 60 },
    price_city_id: { type: ['integer', 'null'], minimum: 1 }, // чьи цены показывает сайт
  } } },
}, async (req) => {
  const b = req.body as any;
  const sets: string[] = [];
  const vals: unknown[] = [];
  const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if ('maintenance' in b) set('maintenance', b.maintenance);
  if ('site_name' in b) set('site_name', b.site_name?.trim() || null);
  if ('price_city_id' in b) set('price_city_id', b.price_city_id);
  // Можно вставить и ID, и весь код из GTM — берём из него ID контейнера
  if ('gtm_id' in b) {
    const raw = b.gtm_id?.trim() || null;
    const id = raw?.match(/GTM-[A-Z0-9]{4,12}/i)?.[0].toUpperCase();
    if (raw && !id) throw httpError(400, 'Не нашли ID контейнера. Он выглядит так: GTM-XXXXXXX — или вставьте код целиком из Google Tag Manager');
    set('gtm_id', id ?? null);
  }
  if (!sets.length) return { ok: true };
  const rows = await q(req, `UPDATE site_settings SET ${sets.join(', ')} RETURNING id`, vals).catch((e) => {
    if (e.code === '23514') throw httpError(400, 'ID контейнера выглядит так: GTM-XXXXXXX (его показывает Google Tag Manager)');
    throw e;
  });
  if (!rows.length) throw httpError(403, 'Менять настройки сайта может руководитель или сотрудник с правом «Сайт»');
  resetSiteCache();
  return { ok: true };
});

// Фото → WebP до 2400 px. Видео — MP4/WebM до 50 МБ: проверяем начало файла, а не только то, что прислал браузер.
const VIDEO_MAX = 50 * 1024 * 1024;
const isVideoHead = (b: Buffer) => b.subarray(4, 8).toString('latin1') === 'ftyp' // MP4
  || b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])); // WebM
async function removeMedia(url: string | null | undefined) {
  if (url?.startsWith('/media/')) await unlink(join(MEDIA_DIR, url.slice('/media/'.length).replace(/[\\/]/g, ''))).catch(() => {});
}
app.post('/api/slides/:id/media', async (req) => {
  userId(req);
  const file = await req.file({ limits: { fileSize: VIDEO_MAX, files: 1 } });
  if (!file) throw httpError(400, 'Выберите файл');
  const video = { 'video/mp4': 'mp4', 'video/webm': 'webm' }[file.mimetype];
  if (!video && !IMAGE_TYPES.has(file.mimetype)) { file.file.resume(); throw httpError(400, 'Можно загрузить фото (JPG, PNG, WebP) или видео (MP4, WebM)'); }
  const name = `${randomUUID()}.${video ?? 'webp'}`;
  const path = join(MEDIA_DIR, name);
  try {
    if (video) {
      const tooBig = () => httpError(400, 'Видео больше 50 МБ — сожмите его или укоротите');
      await pipeline(file.file, createWriteStream(path)).catch((e) => { throw e.code === 'FST_REQ_FILE_TOO_LARGE' ? tooBig() : e; });
      if (file.file.truncated) throw tooBig();
      const fh = await open(path);
      const head = Buffer.alloc(12);
      await fh.read(head, 0, 12, 0).finally(() => fh.close());
      if (!isVideoHead(head)) throw httpError(400, 'Файл повреждён или это не видео MP4/WebM');
    } else {
      const buf = await file.toBuffer().catch((e) => { throw e.code === 'FST_REQ_FILE_TOO_LARGE' ? httpError(400, 'Файл больше 50 МБ') : e; });
      if (buf.length > 10 * 1024 * 1024) throw httpError(400, 'Фото больше 10 МБ');
      await sharp(buf).rotate().resize({ width: 2400, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 })
        .toFile(path).catch(() => { throw httpError(400, 'Файл повреждён или это не изображение'); });
    }
    const [old] = await q(req, 'SELECT media_url FROM slides WHERE id = $1', [(req.params as any).id]);
    const rows = await q(req, 'UPDATE slides SET media_url = $2, media_type = $3 WHERE id = $1 RETURNING id',
      [(req.params as any).id, '/media/' + name, video ? 'video' : 'image']);
    if (!rows.length) throw httpError(403, 'Слайд не найден или нет права «Сайт»');
    await removeMedia(old?.media_url);
    return { media_url: '/media/' + name, media_type: video ? 'video' : 'image' };
  } catch (e) {
    await unlink(path).catch(() => {});
    throw e;
  }
});

app.post('/api/slides/:id/media/delete', async (req) => {
  const [old] = await q(req, 'SELECT media_url FROM slides WHERE id = $1', [(req.params as any).id]);
  const rows = await q(req, 'UPDATE slides SET media_url = NULL, media_type = NULL WHERE id = $1 RETURNING id', [(req.params as any).id]);
  if (!rows.length) throw httpError(403, 'Слайд не найден или нет права «Сайт»');
  await removeMedia(old?.media_url);
  return { ok: true };
});

// ---------- Сайт (публично) ----------
app.get('/health', async () => withUser(null, async (c) => (await c.query('SELECT 1 AS ok')).rows[0]));

app.get('/api/catalog', async () => withUser(null, async (c) => (await c.query('SELECT * FROM v_catalog')).rows));

// Оповещения о безопасности: сигнал из базы → сообщение в Telegram
await startSecurityAlerts(app.log);

// Первый вход руководителя из .env (только если у руководителя ещё нет логина)
const { OWNER_LOGIN, OWNER_PASSWORD } = process.env;
if (OWNER_LOGIN && OWNER_PASSWORD) {
  const [{ created }] = await withUser(null, async (c) =>
    (await c.query('SELECT ensure_owner_login($1, $2) AS created', [OWNER_LOGIN, OWNER_PASSWORD])).rows);
  if (created) app.log.info(`Создан вход руководителя из .env: ${OWNER_LOGIN}`);
}

await app.listen({ port: Number(process.env.PORT ?? 3000), host: '127.0.0.1' });
