// Оповещения о безопасности в Telegram (раздел «🛡 Безопасность»).
// База шлёт сигнал pg_notify('security', id записи журнала) при входах, неудачных входах, смене паролей и доступов.
// Здесь: слушаем сигнал, по настройкам решаем, о чём сообщить, и отправляем сообщение боту.
import type { FastifyBaseLogger } from 'fastify';
import { pool, withUser } from './db.ts';

type Settings = { tg_token: string | null; tg_chat_id: string | null; alerts: Record<string, boolean> };
export const tgStatus: { at?: string; ok?: boolean; error?: string } = {};

// Адрес API Telegram; переменная окружения — только для проверок с поддельным сервером
const TG = process.env.TELEGRAM_API_URL ?? 'https://api.telegram.org';
const h = (s: unknown) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);

export async function sendTelegram(token: string, chatId: string, text: string) {
  try {
    const res = await fetch(`${TG}/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
    const out = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    Object.assign(tgStatus, { at: new Date().toISOString(), ok: !!out.ok, error: out.ok ? undefined : out.description ?? `HTTP ${res.status}` });
  } catch (e) {
    Object.assign(tgStatus, { at: new Date().toISOString(), ok: false, error: (e as Error).message });
  }
  return tgStatus;
}

// Чаты, которые писали боту (или куда его добавили): чтобы не искать ID вручную
export async function findChats(token: string) {
  const res = await fetch(`${TG}/bot${token}/getUpdates?allowed_updates=${encodeURIComponent('["message","channel_post","my_chat_member"]')}`,
    { signal: AbortSignal.timeout(10_000) });
  const out = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: any[] };
  if (!out.ok) throw Object.assign(new Error(out.description === 'Unauthorized' ? 'Неверный токен бота' : out.description ?? 'Telegram не ответил'), { statusCode: 400 });
  const chats = new Map<string, { id: string; title: string; type: string }>();
  for (const u of out.result ?? []) {
    const c = u.message?.chat ?? u.channel_post?.chat ?? u.my_chat_member?.chat;
    if (c) chats.set(String(c.id), { id: String(c.id), type: c.type, title: c.title ?? [c.first_name, c.last_name].filter(Boolean).join(' ') + (c.username ? ` (@${c.username})` : '') });
  }
  return [...chats.values()];
}

const FIELDS: Record<string, string> = {
  role: 'роль', active: 'работает', perms: 'права', orders_scope: 'видит заказы', stock_cities: 'видит склады', city_id: 'город',
  must_change_password: 'сменить пароль при входе',
};
const PERMS: Record<string, string> = {
  products: 'Товары', stock: 'Склад', discounts: 'Скидки', reviews: 'Отзывы', site: 'Сайт', branches: 'Филиалы', refs: 'Справочники', purchases: 'Закупки',
  own: 'только свои', city: 'свой город', all: 'все', owner: 'руководитель', manager: 'менеджер',
};
const show = (v: unknown) => (Array.isArray(v) ? (v.length ? v.map((x) => PERMS[x] ?? x).join(', ') : 'нет') : typeof v === 'string' && PERMS[v] ? PERMS[v] : v === true ? 'да' : v === false ? 'нет' : String(v ?? '—'));

// Текст оповещения и его вид (для галочек в настройках); null — не сообщать
function message(e: any): { kind: string; key?: string; text: string } | null {
  const who = e.actor ? `${h(e.actor)}${e.actor_role === 'owner' ? ' (руководитель)' : e.actor_role === 'admin' ? ' (администратор)' : ''}` : 'неизвестный';
  const where = e.ip ? `\nАдрес: <code>${h(e.ip)}</code>${e.ua ? `\nБраузер: ${h(String(e.ua).slice(0, 120))}` : ''}` : '';
  if (e.action === 'LOGIN_FAILED') {
    if (e.fails < 5) return null;
    return { kind: 'bruteforce', key: `bf:${e.ip}`,
      text: `⚠️ <b>Похоже на подбор пароля</b>\n${e.fails} неудачных попыток входа за 15 минут.\nЛогины: ${h((e.logins ?? []).join(', ') || '—')}${where}\n\nПосле 10 попыток адрес блокируется на 15 минут. Разблокировать — «Безопасность → Обзор».` };
  }
  if (e.action === 'LOGIN') {
    if (!e.new_ip) return null;
    return { kind: 'new_ip', text: `🔑 <b>${e.first_login ? 'Первый вход' : 'Вход с нового адреса'}</b>\n${who}${where}\n\nЕсли это не вы или не ваш сотрудник — смените пароль в «Сотрудники → Сбросить пароль».` };
  }
  const acts: Record<string, string> = {
    PASSWORD_RESET: `♻️ <b>Сброшен пароль</b>\nСотрудник: ${h(e.target)}\nСбросил: ${who}`,
    PASSWORD_CHANGED: `🔐 <b>Сотрудник сменил свой пароль</b>\n${who}`,
    LOGIN_CREATED: `🆕 <b>Выдан вход в программу</b>\nСотрудник: ${h(e.target)}\nВыдал: ${who}`,
    LOGIN_CHANGED: `✏️ <b>Изменён логин</b>\nСотрудник: ${h(e.target)}\nИзменил: ${who}`,
  };
  if (acts[e.action]) return { kind: 'accounts', text: acts[e.action] };
  if (e.table === 'users') {
    if (e.action === 'INSERT') return { kind: 'accounts', text: `👤 <b>Добавлен сотрудник</b>\n${h(e.new?.full_name)} — ${({ owner: 'руководитель', admin: 'администратор' } as Record<string, string>)[e.new?.role] ?? 'менеджер'}\nДобавил: ${who}` };
    if (e.action === 'DELETE') return { kind: 'accounts', text: `🗑 <b>Удалён сотрудник</b>\n${h(e.old?.full_name)}\nУдалил: ${who}` };
    const changes = Object.keys(FIELDS).filter((k) => JSON.stringify(e.old?.[k]) !== JSON.stringify(e.new?.[k]))
      .map((k) => `• ${FIELDS[k]}: ${h(show(e.old?.[k]))} → <b>${h(show(e.new?.[k]))}</b>`);
    if (!changes.length) return null;
    const off = e.old?.active && !e.new?.active;
    return { kind: 'accounts', text: `${off ? '⛔ <b>Сотрудник отключён</b>' : '🛡 <b>Изменены доступы сотрудника</b>'}\n${h(e.new?.full_name)}\n${changes.join('\n')}\nИзменил: ${who}` };
  }
  return null;
}

// shortcut: «не чаще раза в час» по адресу — в памяти; после перезапуска сервера оповещение может прийти повторно
const lastSent = new Map<string, number>();

async function handle(id: string, log: FastifyBaseLogger) {
  const [s] = (await withUser(null, async (c) => (await c.query('SELECT * FROM security_tg()')).rows)) as Settings[];
  if (!s?.tg_token || !s.tg_chat_id) return;
  const [{ e }] = await withUser(null, async (c) => (await c.query('SELECT security_event($1) AS e', [id])).rows);
  const m = e && message(e);
  if (!m || s.alerts?.[m.kind] === false) return;
  if (m.key) {
    if (Date.now() - (lastSent.get(m.key) ?? 0) < 60 * 60_000) return;
    lastSent.set(m.key, Date.now());
  }
  const st = await sendTelegram(s.tg_token, s.tg_chat_id, `${m.text}\n\n<i>${h(process.env.SITE_NAME ?? 'Учёт продаж')} · ${new Date(e.at).toLocaleString('ru-RU', { timeZone: 'Asia/Almaty' })}</i>`);
  if (!st.ok) log.warn({ error: st.error }, 'Telegram: оповещение не отправлено');
}

// Постоянное подключение к базе только для сигнала; при обрыве — переподключение через 5 секунд
export async function startSecurityAlerts(log: FastifyBaseLogger) {
  const connect = async () => {
    try {
      const client = await pool.connect();
      const retry = () => { client.release(true); setTimeout(connect, 5000); };
      client.on('error', (err) => { log.warn({ err }, 'Оповещения: связь с базой прервалась'); retry(); });
      client.on('notification', (n) => { if (n.payload) handle(n.payload, log).catch((err) => log.error({ err }, 'Оповещения: ошибка')); });
      await client.query('LISTEN security');
    } catch (err) {
      log.warn({ err }, 'Оповещения: нет связи с базой, пробую снова');
      setTimeout(connect, 5000);
    }
  };
  await connect();
}

// Новая заявка с сайта → чат филиала (cities.tg_chat_id) тем же ботом. Нет бота или чата у филиала — молча пропускаем.
export async function notifyLead(id: number, log: FastifyBaseLogger) {
  const [{ l }] = await withUser(null, async (c) => (await c.query('SELECT lead_tg($1) AS l', [id])).rows);
  if (!l?.token || !l.chat) return;
  const p = String(l.phone ?? '');
  const phone = /^7\d{10}$/.test(p) ? `+7 (${p.slice(1, 4)}) ${p.slice(4, 7)}-${p.slice(7, 9)}-${p.slice(9)}` : p;
  const product = l.product ? `${l.product}${l.variant ? ` — ${l.variant}` : ''}${l.sku ? ` (${l.sku})` : ''}` : '';
  const site = (process.env.SITE_URL ?? '').replace(/\/$/, '');
  const text = [
    `${l.preorder ? '🕒 <b>Предзаказ с сайта</b>' : '🛒 <b>Новая заявка с сайта</b>'} · ${h(l.city)}`,
    `Имя: <b>${h(l.name)}</b>`, `Телефон: ${h(phone)}`,
    product && `Товар: ${h(product)}`, l.message && `Комментарий: ${h(l.message)}`,
    l.utm_source && `Реклама: ${h(l.utm_source)}`, l.lang === 'kk' && 'Язык: казахский',
    site && `\n<a href="${h(site)}/crm/#leads">Открыть заявки</a>`,
    `\n<i>${new Date(l.at).toLocaleString('ru-RU', { timeZone: 'Asia/Almaty' })}</i>`,
  ].filter(Boolean).join('\n');
  const st = await sendTelegram(l.token, l.chat, text);
  if (!st.ok) log.warn({ error: st.error, city: l.city }, 'Telegram: заявка в чат филиала не отправлена');
}

// Имя бота (@username) — показываем сотруднику, куда отправить код-связку для 2FA
export async function botUsername(token: string): Promise<string | null> {
  try {
    const res = await fetch(`${TG}/bot${token}/getMe`, { signal: AbortSignal.timeout(10_000) });
    const out = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: { username?: string } };
    return out.ok ? out.result?.username ?? null : null;
  } catch { return null; }
}

// Найти личный чат сотрудника по коду-связке: сообщение боту, содержащее этот код
export async function findLinkChat(token: string, code: string): Promise<string | null> {
  const res = await fetch(`${TG}/bot${token}/getUpdates?allowed_updates=${encodeURIComponent('["message"]')}`,
    { signal: AbortSignal.timeout(10_000) });
  const out = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: any[] };
  if (!out.ok) return null;
  const want = code.trim().toLowerCase();
  // Берём последнее совпадение
  for (const u of [...(out.result ?? [])].reverse()) {
    const m = u.message;
    if (m?.chat?.type === 'private' && String(m.text ?? '').toLowerCase().includes(want)) return String(m.chat.id);
  }
  return null;
}
