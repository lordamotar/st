import Fastify, { type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import multipart from '@fastify/multipart';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { withUser } from './db.ts';
import { registerSite } from './site/site.ts';

// Права доступа здесь не дублируются: их проверяет база (RLS и функции в db/init).
// Бэкенд только узнаёт, кто вошёл, и передаёт это базе через app.user_id.

const { SESSION_SECRET } = process.env;
if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
  throw new Error('Заполните SESSION_SECRET в файле .env (не короче 32 символов)');
}
const SESSION_DAYS = 14;

const app = Fastify({ logger: true });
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
const nstrS = { type: ['string', 'null'] } as const;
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
  const [me] = await q(req, `SELECT u.id, u.full_name, u.role, u.city_id, c.name AS city, u.orders_scope, u.stock_cities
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

app.get('/api/refs/:kind', async (req) => q(req, `SELECT id, name, active FROM ${refTable(req)} ORDER BY active DESC, name`));

app.post('/api/refs/:kind', {
  schema: { body: { type: 'object', required: ['name'], properties: { name: str } } },
}, async (req) => {
  const name = (req.body as any).name.trim();
  if (!name) throw httpError(400, 'Укажите название');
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

// ---------- Склад: поступление, списание, перемещение, инвентаризация (только руководитель — проверяет база) ----------
const posInt = { type: 'integer', minimum: 1 } as const;

app.post('/api/stock/receipt', {
  schema: {
    body: {
      type: 'object', required: ['city_id', 'items'],
      properties: {
        city_id: int, comment: str,
        items: { type: 'array', minItems: 1, items: { type: 'object', required: ['variant_id', 'qty'], properties: { variant_id: int, qty: posInt } } },
      },
    },
  },
}, async (req) => {
  const b = req.body as any;
  await withUser(userId(req), async (c) => {
    for (const it of b.items) await c.query('SELECT add_receipt($1, $2, $3, $4)', [b.city_id, it.variant_id, it.qty, b.comment || null]);
  });
  return { ok: true };
});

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
           u.full_name AS user_name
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
                 u.orders_scope, u.stock_cities
          FROM users u LEFT JOIN cities c ON c.id = u.city_id LEFT JOIN user_logins l ON l.user_id = u.id
          WHERE is_owner() OR u.id = current_app_user_id()
          ORDER BY u.active DESC, u.full_name`));

const loginBody = { login: str, password: str };
// stock_cities — города, чьи остатки менеджер видит кроме своего (свой виден всегда)
const scopeBody = {
  orders_scope: { enum: ['own', 'city', 'all'] },
  stock_cities: { type: 'array', items: int, uniqueItems: true },
};

// Уровни доступа менеджера (менять может только руководитель — проверяет база)
app.post('/api/users/:id/access', {
  schema: { body: { type: 'object', required: ['orders_scope', 'stock_cities'], properties: scopeBody } },
}, async (req) => {
  const b = req.body as any;
  const rows = await q(req, 'UPDATE users SET orders_scope = $2, stock_cities = $3 WHERE id = $1 RETURNING id',
    [(req.params as any).id, b.orders_scope, b.stock_cities]);
  if (!rows.length) throw httpError(403, 'Действие доступно только руководителю');
  return { ok: true };
});

app.post('/api/users', {
  schema: {
    body: {
      type: 'object', required: ['full_name', 'role', 'login', 'password'],
      properties: { full_name: str, phone: str, role: { enum: ['owner', 'manager'] }, city_id: int, ...loginBody, ...scopeBody },
    },
  },
}, async (req) => {
  const b = req.body as any;
  return withUser(userId(req), async (c) => {
    const { rows: [u] } = await c.query(
      `INSERT INTO users (full_name, phone, role, city_id, orders_scope, stock_cities)
       VALUES ($1, $2, $3, $4, coalesce($5, 'own'), coalesce($6::int[], '{}')) RETURNING id`,
      [b.full_name.trim(), b.phone || null, b.role, b.role === 'manager' ? b.city_id ?? null : null,
        b.orders_scope ?? null, b.stock_cities ?? null]);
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
      'whatsapp', 'opening_hours', 'lat', 'lng', 'map_url'],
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
  if (!rows.length) throw httpError(403, 'Действие доступно только руководителю');
  return { ok: true };
});
app.post('/api/site-info/:kind/:id/delete', async (req) => {
  const [kind, t] = siteInfo(req);
  if (!t.del) throw httpError(404, 'Здесь нельзя удалять');
  const rows = await q(req, `DELETE FROM ${kind} WHERE id = $1 RETURNING id`, [(req.params as any).id]);
  if (!rows.length) throw httpError(403, 'Действие доступно только руководителю');
  return { ok: true };
});

// ---------- Сайт (публично) ----------
app.get('/health', async () => withUser(null, async (c) => (await c.query('SELECT 1 AS ok')).rows[0]));

app.get('/api/catalog', async () => withUser(null, async (c) => (await c.query('SELECT * FROM v_catalog')).rows));

// Первый вход руководителя из .env (только если у руководителя ещё нет логина)
const { OWNER_LOGIN, OWNER_PASSWORD } = process.env;
if (OWNER_LOGIN && OWNER_PASSWORD) {
  const [{ created }] = await withUser(null, async (c) =>
    (await c.query('SELECT ensure_owner_login($1, $2) AS created', [OWNER_LOGIN, OWNER_PASSWORD])).rows);
  if (created) app.log.info(`Создан вход руководителя из .env: ${OWNER_LOGIN}`);
}

await app.listen({ port: Number(process.env.PORT ?? 3000), host: '127.0.0.1' });
