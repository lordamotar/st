'use strict';
// Интерфейс для сотрудников (вид и механика — по образцу other/callcenter.leads).
// Что кому видно, решает база: менеджер получает только свой город и без закупа/маржи.
// Здесь лишь прячем лишние кнопки.

const main = document.getElementById('main');
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (v, digits = 0) => (v == null ? '—' : Number(v).toLocaleString('ru-RU', { maximumFractionDigits: digits }));
const money = (v) => (v == null ? '—' : fmt(v) + ' ₸');
const iso = (d) => d.toLocaleDateString('sv-SE'); // ГГГГ-ММ-ДД по местному времени
const today = () => iso(new Date());
const shiftDays = (n) => { const d = new Date(); return iso(new Date(d.getFullYear(), d.getMonth(), d.getDate() - n)); };
const STATUS = {
  confirmed: ['Проведён', 'badge-green'], pending_approval: ['Ждёт подтверждения', 'badge-yellow'], cancelled: ['Отменён', 'badge-red'],
};
const badge = (s) => `<span class="badge ${STATUS[s][1]}">${STATUS[s][0]}</span>`;
const clientName = (r) => [r.client_first_name, r.client_last_name].filter(Boolean).join(' ');

let me = null;
let dicts = null;
// Администратор — те же права, что у руководителя (в базе так же: is_owner = «не менеджер»)
const isOwner = () => !!me && me.role !== 'manager';
const ROLE = { owner: 'Руководитель', admin: 'Администратор', manager: 'Менеджер' };
// Права по блокам (выдаёт руководитель в «Сотрудники → ⚙️ Доступы»); у руководителя есть все. Проверяет и база.
const PERMS = {
  products: ['Товары', 'карточки, фото, цены, категории'],
  stock: ['Склад', 'поступление, списание, перемещение, инвентаризация'],
  discounts: ['Скидки', 'подтверждать заказы со скидкой выше порога'],
  reviews: ['Отзывы', 'публиковать и удалять отзывы'],
  site: ['Сайт', 'страницы, вопросы-ответы, тексты категорий'],
  branches: ['Филиалы', 'города, адреса и телефоны салонов'],
  refs: ['Справочники', 'источники, оплата, доставка, населённые пункты'],
  purchases: ['Закупки', 'поставщики, приходы, оплаты; видит цены закупа в приходах'],
};
const can = (perm) => isOwner() || !!me?.perms?.includes(perm);
// Видит ли сотрудник чужие заказы и чьи остатки (уровни доступа настраивает руководитель; фильтрует база)
const seesOthers = () => isOwner() || me.orders_scope !== 'own';
// Остатки каких городов видны: руководителю все, менеджеру свой (первым) + отмеченные руководителем
const stockCities = () => (isOwner() ? dicts.cities
  : dicts.cities.filter((c) => c.id === me.city_id || me.stock_cities.includes(c.id)).sort((a, b) => (b.id === me.city_id) - (a.id === me.city_id)));
const SCOPES = { orders: { own: 'Только свои', city: 'Весь свой город', all: 'Все города' } };
const cityTitle = () => (isOwner() ? '' : ' · ' + esc(me.city));

// ---------- Общие помощники ----------
async function api(path, body) {
  const res = await fetch('/api' + path, body === undefined ? {} : body instanceof FormData ? { method: 'POST', body } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Ошибка ' + res.status), { status: res.status });
  return data;
}

function toast(msg, type = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + type;
  t.textContent = msg;
  $('#toasts').append(t);
  setTimeout(() => t.remove(), type === 'error' ? 6000 : 3500);
}

function showError(x, el) {
  if (x.status === 401 && me) { closeModal(); return showLogin('Сессия закончилась, войдите снова'); }
  if (el) el.textContent = x.message; else toast(x.message, 'error');
}

// Отправка формы: блокируем кнопку, ошибку пишем в .error внутри формы
function onSubmit(form, fn) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('.error', form);
    if (err) err.textContent = '';
    if (e.submitter) e.submitter.disabled = true;
    try { await fn(Object.fromEntries(new FormData(form)), e.submitter); } catch (x) { showError(x, err); } finally { if (e.submitter) e.submitter.disabled = false; }
  });
}

// Маска телефона: «+7» стоит перед полем, в поле 10 цифр в виде (701) 123-45-67.
// Вставленный целиком номер «8 701…» или «+7 701…» обрезается до 10 цифр.
const phoneDigits = (v) => {
  let d = v.replace(/\D/g, '');
  // Номера Казахстана после +7 начинаются с 7, поэтому «8» в начале — всегда междугородний префикс
  if (d[0] === '8') d = d.slice(1);
  // Отформатированное значение начинается с «(» — там кода страны нет, лишние цифры просто отрезаем
  if (!v.startsWith('(') && d.length > 10 && (d[0] === '7' || d[0] === '8')) d = d.slice(1);
  return d.slice(0, 10);
};
const formatPhone = (d) => (d ? `(${d.slice(0, 3)}` : '') + (d.length > 3 ? `) ${d.slice(3, 6)}` : '') +
  (d.length > 6 ? `-${d.slice(6, 8)}` : '') + (d.length > 8 ? `-${d.slice(8, 10)}` : '');
function phoneMask(input) {
  let prev = '';
  input.addEventListener('input', (e) => {
    let d = phoneDigits(input.value);
    // Стёрли скобку или дефис — стираем и цифру перед ним, иначе маска вернёт символ обратно
    if (e.inputType?.startsWith('delete') && d === prev) d = d.slice(0, -1);
    input.value = formatPhone(d);
    prev = d;
  });
}

const opts = (list, empty) => (empty ? `<option value="">${empty}</option>` : '') +
  list.map((x) => `<option value="${esc(x.id ?? x)}">${esc(x.name ?? x.full_name ?? x)}</option>`).join('');

// cols: [{ t: 'Заголовок', v: (row) => html, num: true, f: html для итоговой строки }], attrs: атрибуты строки
function table(cols, rows, attrs = () => '') {
  if (!rows.length) return '<p class="empty">Нет данных</p>';
  const foot = cols.some((c) => c.f !== undefined)
    ? `<tfoot><tr>${cols.map((c) => `<td class="${c.num ? 'num' : ''}">${c.f ?? ''}</td>`).join('')}</tr></tfoot>` : '';
  return `<table><thead><tr>${cols.map((c) => `<th class="${c.num ? 'num' : ''}">${c.t}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr ${attrs(r)}>${cols.map((c) => `<td class="${c.num ? 'num' : ''}">${c.v(r)}</td>`).join('')}</tr>`).join('')}</tbody>${foot}</table>`;
}

// ---------- Модальное окно ----------
// full — окно на всю страницу (мастер заказа)
function openModal(html, narrow = false, full = false) {
  const m = $('#modal');
  m.className = 'modal' + (narrow ? ' narrow' : '') + (full ? ' full' : '');
  m.innerHTML = html;
  $('#modal-bg').classList.toggle('full', full);
  $('#modal-bg').classList.add('open');
  return m;
}
function closeCatalog() { $('#cat-bg').classList.remove('open'); $('#cat').innerHTML = ''; }
function closeModal() { closeCatalog(); $('#modal-bg').classList.remove('open'); $('#modal').innerHTML = ''; renderDraftBanner(); }
$('#modal-bg').addEventListener('click', (e) => { if (e.target.id === 'modal-bg' || e.target.closest('[data-close]')) closeModal(); });
$('#cat-bg').addEventListener('click', (e) => { if (e.target.id === 'cat-bg' || e.target.closest('[data-close-cat]')) closeCatalog(); });
// Esc закрывает верхнее окно: сначала каталог, потом мастер
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if ($('#cat-bg').classList.contains('open')) closeCatalog(); else closeModal();
});
const modalHead = (title) => `<div class="modal-header"><h2>${title}</h2><button type="button" class="modal-close" data-close>✕</button></div>`;

// ---------- Черновик заказа ----------
// Всё, что введено в мастере заказа, лежит в браузере, пока заказ не оформлен или черновик не удалён:
// случайная перезагрузка страницы или закрытие окна ничего не теряет. У каждого сотрудника свой черновик.
// Хранилище может быть недоступно (приватный режим) — тогда черновика просто нет.
const draftKey = () => `st-order-draft-${me?.id}`;
function loadDraft() {
  if (!me) return null;
  try { const d = JSON.parse(localStorage.getItem(draftKey())); return d?.v === 1 && Array.isArray(d.items) ? d : null; } catch { return null; }
}
function storeDraft(d) { try { localStorage.setItem(draftKey(), JSON.stringify(d)); } catch { /* без черновика */ } }
function removeDraft() { try { localStorage.removeItem(draftKey()); } catch { /* нечего удалять */ } }
const draftInfo = (d) => {
  const qty = d.items.reduce((s, i) => s + i.qty, 0);
  const sum = d.items.reduce((s, i) => s + i.qty * i.sale_price, 0);
  const who = [d.fields.first_name, d.fields.last_name].filter(Boolean).join(' ');
  return `<div><span>Товаров</span>${qty} шт. · ${money(sum)}</div>
    <div><span>Покупатель</span>${esc(who || '—')}${d.fields.phone ? ', +7 ' + esc(d.fields.phone) : ''}</div>
    <div><span>Сохранён</span>${new Date(d.at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</div>`;
};

// После входа или перезагрузки: предложить продолжить начатый заказ
function offerDraft() {
  const d = loadDraft();
  if (!d) return;
  const m = openModal(`${modalHead('📝 Незавершённый заказ')}
    <div class="modal-body"><p>Вы начали оформлять заказ и не закончили — например, страница обновилась. Продолжить?</p>
      <div class="info-grid">${draftInfo(d)}</div></div>
    <div class="modal-footer"><button type="button" class="btn btn-danger" id="dr-del" style="margin-right:auto">🗑 Удалить черновик</button>
      <button type="button" class="btn" data-close>Позже</button>
      <button type="button" class="btn btn-primary" id="dr-restore">↩ Восстановить</button></div>`, true);
  $('#dr-del', m).addEventListener('click', () => { removeDraft(); closeModal(); toast('Черновик удалён'); });
  $('#dr-restore', m).addEventListener('click', () => openCreate(null, d));
}

// Плашка на странице заказов, пока черновик есть
function renderDraftBanner() {
  const el = $('#draft-banner');
  if (!el) return;
  const d = loadDraft();
  el.innerHTML = d ? `<div class="banner">📝 Есть незавершённый заказ (${d.items.reduce((s, i) => s + i.qty, 0)} шт.,
      ${esc([d.fields.first_name, d.fields.last_name].filter(Boolean).join(' ') || 'покупатель не указан')})
      <button type="button" class="btn btn-sm btn-primary" id="db-restore">↩ Восстановить</button>
      <button type="button" class="btn btn-sm" id="db-del">🗑 Удалить</button></div>` : '';
  $('#db-restore', el)?.addEventListener('click', () => openCreate(null, loadDraft()));
  $('#db-del', el)?.addEventListener('click', () => { removeDraft(); renderDraftBanner(); toast('Черновик удалён'); });
}

// ---------- Вход ----------
function showLogin(msg = '') {
  me = null;
  $('#top').hidden = true;
  $('#burger').hidden = true;
  main.innerHTML = `<form class="login" id="f">
    <img class="login-logo" src="/assets/logo.png?v=2" alt="Stoly Sklad" width="120" height="120">
    <h1>Вход в систему</h1>
    <label class="field"><span>Логин</span><input name="login" autocomplete="username" required autofocus></label>
    <label class="field"><span>Пароль</span><input name="password" type="password" autocomplete="current-password" required></label>
    <p class="error">${esc(msg)}</p>
    <button type="submit" class="btn btn-primary">Войти</button>
    <button type="button" class="link login-lang" data-lang-toggle>🌐 Қазақша</button></form>`;
  onSubmit($('#f'), async (d) => {
    const r = await api('/login', d);
    if (r && r.twofa) return show2fa();
    await start();
  });
}

// Второй шаг входа: код из Telegram
function show2fa() {
  main.innerHTML = `<form class="login" id="f2">
    <img class="login-logo" src="/assets/logo.png?v=2" alt="Stoly Sklad" width="120" height="120">
    <h1>Подтверждение входа</h1>
    <p class="muted">Мы отправили код в ваш Telegram. Введите его, чтобы войти.</p>
    <label class="field"><span>Код из Telegram</span><input name="code" inputmode="numeric" autocomplete="one-time-code" required autofocus></label>
    <p class="error"></p>
    <button type="submit" class="btn btn-primary">Войти</button>
    <button type="button" class="link login-lang" id="back-login">← Назад</button></form>`;
  $('#back-login').addEventListener('click', () => showLogin());
  onSubmit($('#f2'), async (d) => { await api('/login/2fa', { code: d.code.trim() }); await start(); });
}

$('#logout').addEventListener('click', async () => { await api('/logout', {}).catch(() => {}); removeDraft(); showLogin(); });

async function start() {
  me = await api('/me');
  // Пароль сброшен руководителем: пока не задан свой, программа не открывается
  if (me.must_change_password) return showForcedPassword();
  dicts = await api('/dicts');
  applyBrandCrm();
  $('#top').hidden = false;
  $('#burger').hidden = false;
  renderWho();
  route();
  renderTwofaReminder();
  offerDraft();
}
const renderWho = () => {
  $('#who').innerHTML = `<button type="button" class="who-btn" id="who-btn" title="Мой профиль: имя, телефон, пароль">
    ${ROLE[me.role]}:<br><strong>${esc(me.full_name)}</strong>${me.city ? ' · ' + esc(me.city) : ''}<span class="who-edit">⚙️ Профиль</span></button>`;
  $('#who-btn').addEventListener('click', openProfile);
};

const passwordFields = (withOld = true) => `
  ${withOld ? '<label class="field"><span>Текущий пароль *</span><input name="old_password" type="password" required autocomplete="current-password"></label>' : ''}
  <label class="field"><span>Новый пароль * (от 8 символов)</span><input name="new_password" type="password" required minlength="8" autocomplete="new-password"></label>
  <label class="field"><span>Новый пароль ещё раз *</span><input name="new_password2" type="password" required minlength="8" autocomplete="new-password"></label>`;
const checkNewPassword = (d) => {
  if (d.new_password.length < 8) throw new Error('Новый пароль должен быть не короче 8 символов');
  if (d.new_password !== d.new_password2) throw new Error('Новые пароли не совпадают');
};

function showForcedPassword() {
  $('#top').hidden = true;
  $('#burger').hidden = true;
  main.innerHTML = `<form class="login" id="f" autocomplete="off">
    <h1>Задайте свой пароль</h1>
    <p class="muted">${esc(me.full_name)}, руководитель выдал вам временный пароль. Придумайте свой — его будете знать только вы.</p>
    <label class="field"><span>Временный пароль *</span><input name="old_password" type="password" required autocomplete="current-password"></label>
    ${passwordFields(false)}
    <p class="error"></p>
    <button type="submit" class="btn btn-primary">Сохранить и войти</button>
    <button type="button" class="btn" id="f-out">Выйти</button></form>`;
  $('#f-out').addEventListener('click', async () => { await api('/logout', {}).catch(() => {}); removeDraft(); showLogin(); });
  onSubmit($('#f'), async (d) => {
    checkNewPassword(d);
    await api('/me/password', { old_password: d.old_password, new_password: d.new_password });
    toast('Пароль сохранён', 'success');
    await start();
  });
}

// Название компании в CRM берём из настроек сайта (приходит в /api/me), иначе запасное
const CRM_NAME = () => (me?.site_name || 'Stoly Sklad');
function applyBrandCrm() {
  const n = CRM_NAME();
  const st = $('.side-title'); if (st) st.textContent = n;
  document.title = `${n} — учёт продаж`;
}

// Напоминание о 2FA вверху экрана, пока вход через Telegram не настроен
function renderTwofaReminder() {
  const c = $('.content');
  let b = $('#gbanner');
  if (!me || me.twofa) { if (b) b.remove(); return; }
  if (!b) { b = document.createElement('div'); b.id = 'gbanner'; c.insertBefore(b, c.firstChild); }
  b.className = 'gbanner';
  b.innerHTML = `<span>🔐 Для безопасности настройте вход через Telegram (двухфакторную аутентификацию).</span>
    <button type="button" class="btn btn-sm" id="gb-setup">Настроить</button>
    <button type="button" class="link" id="gb-hide">Позже</button>`;
  $('#gb-setup').addEventListener('click', () => openProfile());
  $('#gb-hide').addEventListener('click', () => b.remove());
}

function openProfile() {
  const m = openModal(`${modalHead('⚙️ Мой профиль')}
    <div class="modal-body">
      <form id="pf-main" autocomplete="off">
        <div class="form-grid">
          <label class="field"><span>Имя *</span><input name="full_name" required value="${esc(me.full_name)}"></label>
          <label class="field"><span>Телефон</span><input name="phone" value="${esc(me.phone ?? '')}"></label>
        </div>
        <p class="muted">Логин: <b>${esc(me.login ?? '—')}</b>${me.city ? ` · город: ${esc(me.city)}` : ''}. Логин, город и доступы меняет руководитель.</p>
        <p class="error"></p><button type="submit" class="btn btn-primary btn-sm">💾 Сохранить</button>
      </form>
      <hr>
      <form id="pf-pw" autocomplete="off"><h3>Сменить пароль</h3>
        <div class="form-grid">${passwordFields()}</div>
        <p class="muted">После смены пароля вход на других устройствах закроется.</p>
        <p class="error"></p><button type="submit" class="btn btn-primary btn-sm">🔑 Сменить пароль</button>
      </form>
      <hr>
      <div id="pf-2fa"></div>
    </div>
    <div class="modal-footer"><button type="button" class="btn" data-close>Закрыть</button></div>`, true);
  const tf = $('#pf-2fa', m);
  function render2fa() {
    if (me.twofa) {
      tf.innerHTML = `<h3>Вход через Telegram (2FA)</h3>
        <p class="muted">Включён: при входе после пароля нужен код из Telegram.</p>
        <button type="button" class="btn btn-sm" id="tf-off">Отключить</button><p class="error"></p>`;
      $('#tf-off', tf).addEventListener('click', async () => {
        try { await api('/me/2fa/off', {}); me = await api('/me'); render2fa(); renderTwofaReminder(); toast('Двухфакторный вход отключён'); }
        catch (x) { showError(x, $('.error', tf)); }
      });
    } else {
      tf.innerHTML = `<h3>Вход через Telegram (2FA)</h3>
        <p class="muted">Добавьте второй шаг входа: после пароля код будет приходить в ваш Telegram.</p>
        <button type="button" class="btn btn-primary btn-sm" id="tf-start">Настроить</button>
        <div id="tf-steps" hidden></div><p class="error"></p>`;
      $('#tf-start', tf).addEventListener('click', async () => {
        try {
          const { code, bot } = await api('/me/2fa/start', {});
          const to = bot ? `боту <b>@${esc(bot)}</b>` : 'вашему боту безопасности в Telegram';
          const steps = $('#tf-steps', tf);
          steps.hidden = false;
          steps.innerHTML = `<ol class="tf-ol">
            <li>Откройте ${to} и нажмите «Запустить» (Start).</li>
            <li>Отправьте боту этот код: <code class="tf-code">${esc(code)}</code></li>
            <li>Нажмите «Проверить».</li></ol>
            <button type="button" class="btn btn-primary btn-sm" id="tf-confirm">Проверить</button>`;
          $('#tf-confirm', tf).addEventListener('click', async () => {
            try { await api('/me/2fa/confirm', {}); me = await api('/me'); render2fa(); renderTwofaReminder(); toast('Двухфакторный вход включён', 'success'); }
            catch (x) { showError(x, $('.error', tf)); }
          });
        } catch (x) { showError(x, $('.error', tf)); }
      });
    }
  }
  render2fa();
  onSubmit($('#pf-main', m), async (d) => {
    await api('/me/profile', { full_name: d.full_name, phone: d.phone.trim() || null });
    me = await api('/me');
    renderWho();
    toast('Профиль сохранён', 'success');
  });
  onSubmit($('#pf-pw', m), async (d) => {
    checkNewPassword(d);
    await api('/me/password', { old_password: d.old_password, new_password: d.new_password });
    $('#pf-pw', m).reset();
    toast('Пароль изменён', 'success');
  });
}

// ---------- Страницы и боковое меню ----------
const PAGES = {
  orders: { group: 'Продажи', icon: '📞', title: 'Заказы', render: pageOrders },
  leads: { group: 'Продажи', icon: '📥', title: 'Заявки', render: pageLeads },
  clients: { group: 'Продажи', icon: '👤', title: 'Клиенты', render: pageClients },
  products: { group: 'Товары', icon: '🛋', title: 'Товары', render: pageProducts },
  purchases: { group: 'Товары', icon: '🚚', title: 'Закупки', render: pagePurchases, perm: 'purchases' },
  stock: { group: 'Товары', icon: '📦', title: 'Склад', render: pageStock },
  promotions: { group: 'Товары', icon: '🏷', title: 'Акции', render: pagePromotions },
  reviews: { group: 'Товары', icon: '⭐', title: 'Отзывы', render: pageReviews },
  dashboard: { group: 'Отчёты', icon: '📈', title: 'Дашборд', render: pageDashboard },
  users: { group: 'Настройки', icon: '👥', title: 'Сотрудники', render: pageUsers, owner: true },
  security: { group: 'Настройки', icon: '🛡', title: 'Безопасность', render: pageSecurity, owner: true },
  branches: { group: 'Настройки', icon: '🏢', title: 'Филиалы', render: pageBranches, perm: 'branches' },
  refs: { group: 'Настройки', icon: '📚', title: 'Справочники', render: pageRefs, perm: 'refs' },
  site: { group: 'Настройки', icon: '🌐', title: 'Сайт', render: pageSite, perm: 'site' },
};
const newCount = { leads: 0, reviews: 0 }; // счётчики «новых» в меню
let curPage = 'orders';
const pageAllowed = (p) => (p.owner ? isOwner() : !p.perm || can(p.perm));

function renderNav(key) {
  let group = '';
  $('#nav').innerHTML = Object.entries(PAGES).filter(([, p]) => pageAllowed(p)).map(([k, p]) => {
    const head = p.group !== group ? `<div class="side-group">${(group = p.group)}</div>` : '';
    const cnt = newCount[k] ? `<span class="cnt" title="Новые">${newCount[k]}</span>` : '';
    return `${head}<a href="#${k}" class="${k === key ? 'on' : ''}" title="${p.title}"><span class="ico">${p.icon}</span><span class="txt">${p.title}</span>${cnt}</a>`;
  }).join('');
}
// Счётчики новых заявок и отзывов: при каждом переходе и раз в минуту
async function refreshLeadCount() {
  if (!me) return;
  for (const k of Object.keys(newCount)) newCount[k] = (await api(`/${k}/new-count`).catch(() => ({ n: newCount[k] }))).n;
  renderNav(curPage);
}
setInterval(refreshLeadCount, 60_000);

function route() {
  if (!me) return;
  closeModal();
  $('#app').classList.remove('menu-open');
  let key = location.hash.slice(1);
  if (!PAGES[key] || !pageAllowed(PAGES[key])) key = 'orders';
  curPage = key;
  renderNav(key);
  refreshLeadCount();
  main.innerHTML = '<p class="empty">Загрузка…</p>';
  PAGES[key].render().then(() => {
    // Подсказки раздела — сами при первом входе, если не открыто окно (например, черновик заказа)
    if (curPage === key && !$('#modal-bg').classList.contains('open')) autoTour(key);
  }, (x) => showError(x, main));
}
window.addEventListener('hashchange', route);

// ================= Обучение =================
// Подсказки по шагам: [элемент или null, заголовок, текст]. Шаги, чьих элементов нет на экране, пропускаются
// (нет прав, пустой список, телефон). Текст без тегов — его переводит i18n.js по словарю.
// shortcut: пройденное помним в браузере — на новом устройстве подсказки покажутся снова; руководитель не видит, кто прошёл.
const TOURS = {
  orders: [
    [null, 'Добро пожаловать!', 'Короткое обучение покажет, что где нажимать. Листайте кнопкой «Далее», пропустить можно в любой момент.'],
    ['#nav', 'Меню разделов', 'Слева все разделы: заказы, заявки с сайта, клиенты, товары и склад. В каждом разделе при первом входе тоже будут подсказки.'],
    ['#burger', 'Меню', 'Кнопка «Меню» открывает список разделов: заказы, заявки с сайта, клиенты, товары и склад.'],
    ['#new', 'Новый заказ', 'Здесь оформляется продажа: товары, покупатель, оплата и доставка — по шагам. При первом открытии окна заказа появятся свои подсказки.'],
    ['.stats-tabs-row', 'Вкладки и итоги', 'Вкладки показывают все заказы или только сегодняшние. Рядом — итоги за выбранный период.'],
    ['.filters', 'Поиск и фильтры', 'Найдите заказ по телефону, имени покупателя или номеру. Сузьте список по статусу, источнику и периоду. «Сбросить» вернёт всё как было.'],
    ['#tbody tr', 'Заказ', 'Нажмите на строку, чтобы открыть заказ со всеми подробностями.'],
    ['#who-btn', 'Ваш профиль', 'Здесь можно поменять имя, телефон и пароль.'],
    ['.side [data-lang-toggle]', 'Язык', 'Переключает программу на казахский язык и обратно.'],
    ['.tour-btn', 'Обучение', 'Забыли, что где? Нажмите «Обучение» — подсказки по разделу покажутся снова.'],
  ],
  order_new: [
    ['.wizard-steps', 'Три шага', 'Заказ оформляется в три шага: товары, покупатель, параметры. Черновик сохраняется сам — если закрыть окно, заказ можно будет продолжить.'],
    ['#w-city', 'Город продажи', 'Склад, с которого продаёте. Остатки в каталоге показываются по этому городу.'],
    ['#w-catalog', 'Подбор товара', 'Откройте каталог, найдите товар по названию, цвету или артикулу и нажмите «+ В заказ». Там же видно, сколько штук есть на складе.'],
    ['#w-items', 'Состав заказа', 'Выбранные товары появятся здесь. Цену и количество можно поменять прямо в таблице. Заказ с большой скидкой уйдёт на подтверждение руководителю.'],
    ['#w-next', 'Дальше', 'Шаг 2 — покупатель: введите телефон, и если клиент уже есть, программа его найдёт. Укажите, откуда он пришёл. Шаг 3 — оплата, доставка и комментарий, затем «Оформить заказ».'],
  ],
  leads: [
    [null, 'Заявки с сайта', 'Сюда приходят заявки покупателей с сайта: имя, телефон, товар и комментарий. Новые выделены цветом, их число видно в меню.'],
    ['.header-right .tabs', 'Вкладки', '«Открытые» — заявки, которые ещё ждут ответа. Обработанные и отказы — в соседних вкладках.'],
    ['.l-status', 'Статус заявки', 'Взяли заявку — смените статус и нажмите 💾. В заявке запишется ответственный.'],
    ['.l-comment', 'Заметка', 'Короткая пометка для себя, например «перезвонить в 19:00». Сохраняется кнопкой 💾 в той же строке.'],
    ['[data-lorder]', 'Заказ из заявки', 'Кнопка «Заказ» откроет окно заказа с покупателем и товаром из заявки. После оформления заявка сама станет обработанной.'],
  ],
  clients: [
    [null, 'Клиенты', 'Клиент появляется сам, когда вы оформляете ему заказ. Здесь все ваши покупатели и сумма их покупок.'],
    ['#cl-search', 'Поиск клиента', 'Ищите по имени или хотя бы трём цифрам телефона.'],
    ['#cl-sort', 'Сортировка', 'Сначала недавние покупки, самые крупные покупатели или по алфавиту.'],
    ['#cl-table tr[data-id]', 'Карточка клиента', 'Нажмите на клиента: откроются его данные, все покупки и кнопка нового заказа для него.'],
  ],
  products: [
    ['#p-search', 'Поиск товара', 'Ищите по названию. Рядом фильтры по категории и статусу: на сайте, скрыт или снят с продажи.'],
    ['#p-new', 'Новый товар', 'Добавьте карточку: название, цена, описание, фото и варианты (цвета).'],
    ['#p-table tr[data-id]', 'Карточка товара', 'Нажмите на товар: цена, варианты, фото и описание для сайта. В колонке «Остаток» — сколько штук на складах.'],
  ],
  stock: [
    [null, 'Склад', 'Здесь видно, сколько каждого товара есть в каждом городе.'],
    ['#s-search', 'Поиск', 'Найдите товар по названию или артикулу. «Только в наличии» скроет то, чего нет.'],
    ['#s-city', 'Город', 'Покажет наличие в выбранном городе.'],
    ['#s-table', 'Остатки', 'Зелёное число — товар есть, серый ноль — нет. «В пути» — заказано у поставщика и ещё едет: наведите, чтобы увидеть куда и когда.'],
    ['[data-op="writeoff"]', 'Складские операции', 'Списание, перемещение между городами и инвентаризация.'],
    ['[data-view="moves"]', 'Движения', 'История склада: продажи, приходы, перемещения и списания — с датой и сотрудником.'],
  ],
};
const toursKey = () => `st-tours-${me?.id}`;
const toursDone = () => { try { return JSON.parse(localStorage.getItem(toursKey())) ?? []; } catch { return []; } };
const markTour = (k) => { try { localStorage.setItem(toursKey(), JSON.stringify([...new Set([...toursDone(), k])])); } catch { /* без памяти — покажется снова */ } };
const autoTour = (k) => { if (TOURS[k] && !toursDone().includes(k)) runTour(k); };
const onScreen = (el) => {
  const r = el?.getBoundingClientRect();
  return !!r && r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth;
};
const tourBtn = (k) => `<button type="button" class="btn btn-sm tour-btn" data-tour="${k}" title="Подсказки: что где нажимать">🔔 <span>Обучение</span></button>`;

function runTour(key) {
  const steps = TOURS[key].filter(([sel]) => !sel || onScreen($(sel)));
  if (!steps.length) return;
  $('#tour')?.remove();
  const box = document.createElement('div');
  box.id = 'tour';
  box.innerHTML = '<div class="tour-hole"></div><div class="tour-pop" role="dialog" aria-modal="true"></div>';
  document.body.append(box);
  const hole = $('.tour-hole', box);
  const pop = $('.tour-pop', box);
  let i = 0;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
  const place = () => {
    const el = steps[i][0] && $(steps[i][0]);
    box.classList.toggle('tour-dim', !el);
    hole.hidden = !el;
    const pw = pop.offsetWidth; const ph = pop.offsetHeight;
    if (!el) { pop.style.left = (innerWidth - pw) / 2 + 'px'; pop.style.top = (innerHeight - ph) / 2 + 'px'; return; }
    const r = el.getBoundingClientRect();
    Object.assign(hole.style, { left: r.left - 6 + 'px', top: r.top - 6 + 'px', width: r.width + 12 + 'px', height: r.height + 12 + 'px' });
    // Под элементом, над ним, справа — или внизу экрана, если элемент огромный
    let left = r.left; let top;
    if (r.bottom + 18 + ph < innerHeight) top = r.bottom + 18;
    else if (r.top - 18 - ph > 0) top = r.top - 18 - ph;
    else if (r.right + 18 + pw < innerWidth) { left = r.right + 18; top = r.top; } else top = innerHeight - ph - 12;
    pop.style.left = clamp(left, 12, innerWidth - pw - 12) + 'px';
    pop.style.top = clamp(top, 12, innerHeight - ph - 12) + 'px';
  };
  const show = () => {
    const [sel, title, text] = steps[i];
    if (sel) $(sel).scrollIntoView({ block: 'nearest' });
    const last = i === steps.length - 1;
    pop.innerHTML = `<div class="tour-count">Шаг ${i + 1} из ${steps.length}</div><h3>${title}</h3><p>${text}</p>
      <div class="tour-btns">${last ? '' : '<button type="button" class="btn btn-sm" data-t="skip">Пропустить</button>'}
        ${i ? '<button type="button" class="btn btn-sm" data-t="prev">← Назад</button>' : ''}
        <button type="button" class="btn btn-sm btn-primary" data-t="next">${last ? 'Готово' : 'Далее →'}</button></div>`;
    $('[data-t="next"]', pop).focus();
    requestAnimationFrame(place); // после перевода текста — размер окна уже итоговый
  };
  const close = () => { markTour(key); box.remove(); removeEventListener('resize', place); document.removeEventListener('keydown', onKey, true); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  box.addEventListener('click', (e) => {
    const t = e.target.closest('[data-t]')?.dataset.t;
    if (t === 'skip' || (t === 'next' && i === steps.length - 1)) close();
    else if (t === 'next') { i++; show(); } else if (t === 'prev') { i--; show(); }
  });
  addEventListener('resize', place);
  document.addEventListener('keydown', onKey, true);
  show();
}
// Кнопка «Обучение» в шапке раздела: шапку перерисовывают сами разделы, поэтому возвращаем кнопку после каждой перерисовки
new MutationObserver(() => {
  const h = main.querySelector(':scope > .header');
  if (h && TOURS[curPage] && !$('.tour-btn', h)) h.insertAdjacentHTML('beforeend', tourBtn(curPage));
}).observe(main, { childList: true });
document.addEventListener('click', (e) => {
  const b = e.target.closest('.tour-btn');
  if (b) runTour(b.dataset.tour);
});

// Свёрнутое меню запоминается в браузере
try { if (localStorage.getItem('st-side') === 'collapsed') $('#app').classList.add('collapsed'); } catch { /* без памяти */ }
$('#side-toggle').addEventListener('click', () => {
  const c = $('#app').classList.toggle('collapsed');
  try { localStorage.setItem('st-side', c ? 'collapsed' : ''); } catch { /* без памяти */ }
});
$('#burger').addEventListener('click', () => $('#app').classList.add('menu-open'));
$('#side-bg').addEventListener('click', () => $('#app').classList.remove('menu-open'));

// ================= Заказы =================
// Состояние фильтров живёт между переходами по вкладкам
const O = { from: shiftDays(30), to: today(), tab: 'all', search: '', status: '', source: '', city: '', manager: '', page: 1, size: 25, rows: [] };

async function pageOrders() {
  main.innerHTML = `
    <div class="header">
      <button class="btn btn-primary btn-sm" id="new">➕ Новый заказ</button>
      <div class="header-right">${seesOthers() ? 'Заказы' + cityTitle() : 'Вы видите только свои заказы'}</div>
    </div>
    <div id="draft-banner"></div>
    <div id="banner"></div>
    <div class="stats-tabs-row">
      <div class="tabs">${(seesOthers() ? [['all', 'Все заказы'], ['mine', 'Мои заказы'], ['today', 'Сегодня']] : [['all', 'Мои заказы'], ['today', 'Сегодня']])
        .map(([k, t]) => `<button class="tab ${O.tab === k ? 'active' : ''}" data-tab="${k}">${t}</button>`).join('')}</div>
      <div class="stats-row" id="stats"></div>
    </div>
    <div class="filters">
      <input id="f-search" placeholder="Поиск (телефон, имя, №)..." style="width:240px" value="${esc(O.search)}">
      <select id="f-status">${opts(Object.entries(STATUS).map(([id, [name]]) => ({ id, name })), 'Статус: Все')}</select>
      <select id="f-source">${opts(dicts.sources.map((s) => s.name), 'Источник: Все')}</select>
      ${isOwner() || me.orders_scope === 'all' ? `<select id="f-city">${opts(dicts.cities.map((c) => c.name), 'Город: Все')}</select>` : ''}
      ${seesOthers() ? '<select id="f-manager"></select>' : ''}
      <div class="period-picker"><span>Период:</span>
        <input type="date" id="f-from" value="${O.from}"><span>|</span><input type="date" id="f-to" value="${O.to}"></div>
      <button class="btn btn-sm" id="f-reset">Сбросить</button>
    </div>
    <div class="table-wrap">
      <table><thead><tr><th>№</th><th>Дата</th><th>Город</th><th>Менеджер</th><th>Клиент</th><th>Телефон</th><th>Источник</th>
        <th>Оплата</th><th>Доставка</th><th class="num">Шт.</th><th class="num">Сумма</th><th class="num">Скидка</th><th>Статус</th></tr></thead>
        <tbody id="tbody"></tbody></table>
      <div class="pagination">
        <span id="pag-info"></span>
        <span class="muted">Показывать по:</span>
        <select id="pag-size">${opts([10, 25, 50, 100])}</select>
        <div class="pag-btns" id="pag-btns"></div>
      </div>
    </div>`;

  for (const k of ['status', 'source', 'city']) if ($('#f-' + k)) $('#f-' + k).value = O[k];
  $('#pag-size').value = O.size;
  renderDraftBanner();

  $('#new').addEventListener('click', () => openCreate());
  $$('[data-tab]').forEach((b) => b.addEventListener('click', () => {
    O.tab = b.dataset.tab; O.page = 1;
    $$('[data-tab]').forEach((x) => x.classList.toggle('active', x === b));
    renderOrders();
  }));
  $('#f-search').addEventListener('input', (e) => { O.search = e.target.value; O.page = 1; renderOrders(); });
  for (const k of ['status', 'source', 'city', 'manager']) {
    $('#f-' + k)?.addEventListener('change', (e) => { O[k] = e.target.value; O.page = 1; renderOrders(); });
  }
  for (const k of ['from', 'to']) {
    $('#f-' + k).addEventListener('change', (e) => { O[k] = e.target.value; O.page = 1; loadOrders(); });
  }
  $('#f-reset').addEventListener('click', () => {
    Object.assign(O, { from: shiftDays(30), to: today(), tab: 'all', search: '', status: '', source: '', city: '', manager: '', page: 1 });
    pageOrders().catch((x) => showError(x));
  });
  $('#pag-size').addEventListener('change', (e) => { O.size = Number(e.target.value); O.page = 1; renderOrders(); });
  await loadOrders();
}

async function loadOrders() {
  O.rows = await api(`/orders?from=${O.from}&to=${O.to}`);
  if (!$('#tbody')) return; // ушли со страницы, пока грузилось
  // Менеджеры в фильтре — те, кто есть в загруженных заказах
  if ($('#f-manager')) {
    $('#f-manager').innerHTML = opts([...new Set(O.rows.map((r) => r.manager))].sort(), 'Менеджер: Все');
    $('#f-manager').value = O.manager;
  }
  const pending = O.rows.filter((r) => r.status === 'pending_approval').length;
  $('#banner').innerHTML = can('discounts') && pending
    ? `<div class="banner">⏳ Ждут подтверждения скидки: ${pending}
        <button class="btn btn-sm" id="show-pending">Показать</button></div>` : '';
  $('#show-pending')?.addEventListener('click', () => { O.status = 'pending_approval'; $('#f-status').value = O.status; O.page = 1; renderOrders(); });
  renderOrders();
}

function filteredOrders() {
  const s = O.search.trim().toLowerCase();
  const digits = s.replace(/\D/g, '').replace(/^8(?=\d{10}$)/, '7');
  return O.rows.filter((r) =>
    (O.tab !== 'mine' || r.manager_id === me.id) &&
    (O.tab !== 'today' || r.order_date === today()) &&
    (!O.status || r.status === O.status) && (!O.source || r.source === O.source) &&
    (!O.city || r.city === O.city) && (!O.manager || r.manager === O.manager) &&
    (!s || String(r.id) === s || clientName(r).toLowerCase().includes(s) || (digits.length >= 3 && r.client_phone.includes(digits))));
}

function renderOrders() {
  const list = filteredOrders();
  const done = list.filter((r) => r.status !== 'cancelled');
  const revenue = done.reduce((s, r) => s + Number(r.total), 0);
  const stat = (val, label, color) => `<div class="stat-card" style="border-left-color:${color}">
    <div class="s-val" style="color:${color}">${val}</div><div class="s-lbl">${label}</div></div>`;
  $('#stats').innerHTML =
    stat(list.filter((r) => r.status === 'confirmed').length, 'Проведено', 'var(--green)') +
    stat(list.filter((r) => r.status === 'pending_approval').length, 'Ждут подтверждения', 'var(--yellow)') +
    stat(list.length - done.length, 'Отменено', 'var(--red)') +
    stat(money(revenue), 'Выручка', 'var(--blue)') +
    stat(money(done.length ? revenue / done.length : 0), 'Средний чек', 'var(--info)');

  const pages = Math.max(1, Math.ceil(list.length / O.size));
  O.page = Math.min(O.page, pages);
  const pageRows = list.slice((O.page - 1) * O.size, O.page * O.size);
  $('#tbody').innerHTML = pageRows.length ? pageRows.map((r) => `
    <tr class="click ${r.status === 'cancelled' ? 'row-cancelled' : r.status === 'pending_approval' ? 'row-pending' : ''}" data-id="${r.id}">
      <td><b>${r.id}</b></td><td>${esc(r.order_date)}</td><td>${esc(r.city)}</td><td>${esc(r.manager)}</td>
      <td>${esc(clientName(r))}</td><td>${esc(showPhone(r.client_phone))}</td><td>${esc(r.source)}</td><td>${esc(r.payment_method)}</td><td>${esc(r.delivery_method ?? '—')}</td>
      <td class="num">${r.items_qty}</td><td class="num"><b>${money(r.total)}</b></td>
      <td class="num">${Number(r.discount_total) ? money(r.discount_total) : '—'}</td><td>${badge(r.status)}</td></tr>`).join('')
    : '<tr><td colspan="13" class="empty">Заказов не найдено</td></tr>';
  $$('#tbody tr[data-id]').forEach((tr) => tr.addEventListener('click', () =>
    openOrder(O.rows.find((r) => r.id === tr.dataset.id))));

  $('#pag-info').textContent = list.length
    ? `Показано ${(O.page - 1) * O.size + 1}–${(O.page - 1) * O.size + pageRows.length} из ${list.length}` : 'Нет заказов';
  const nums = [];
  for (let p = Math.max(1, O.page - 2); p <= Math.min(pages, O.page + 2); p++) nums.push(p);
  $('#pag-btns').innerHTML = `<button class="pag-btn" data-p="${O.page - 1}" ${O.page === 1 ? 'disabled' : ''}>‹</button>` +
    nums.map((p) => `<button class="pag-btn ${p === O.page ? 'active' : ''}" data-p="${p}">${p}</button>`).join('') +
    `<button class="pag-btn" data-p="${O.page + 1}" ${O.page === pages ? 'disabled' : ''}>›</button>`;
  $$('#pag-btns [data-p]').forEach((b) => b.addEventListener('click', () => { O.page = Number(b.dataset.p); renderOrders(); }));
}

// Карточка заказа: товары, отмена, подтверждение скидки
async function openOrder(o) {
  const info = (label, value) => (value ? `<div><span>${label}</span>${esc(value)}</div>` : '');
  const m = openModal(`${modalHead(`Заказ №${o.id} &nbsp;${badge(o.status)}`)}
    <form id="act" style="display:contents">
      <div class="modal-body">
        <div class="info-grid">
          ${info('Дата', o.order_date)}${info('Город', o.city)}${info('Менеджер', o.manager)}
          ${info('Клиент', clientName(o))}${info('Телефон', showPhone(o.client_phone))}${info('Источник', o.source)}
          ${info('Город клиента', o.client_city)}${info('Оплата', o.payment_method)}${info('Доставка', o.delivery_method)}${info('Комментарий', o.comment)}${info('Причина отмены', o.cancel_reason)}
        </div>
        <div class="table-wrap" id="items"><p class="empty">Загрузка…</p></div>
        ${o.status === 'cancelled' ? '' : `<label class="field"><span>Причина отмены (если отменяете)</span><input name="reason"></label>`}
        <p class="error"></p>
      </div>
      <div class="modal-footer">
        ${o.status === 'pending_approval' && can('discounts') ? '<button type="submit" value="approve" class="btn btn-success">✅ Подтвердить скидку</button>' : ''}
        ${o.status === 'cancelled' ? '' : '<button type="submit" value="cancel" class="btn btn-danger">Отменить заказ</button>'}
        <button type="button" class="btn" data-close>Закрыть</button>
      </div>
    </form>`);

  onSubmit($('#act', m), async (d, btn) => {
    if (btn?.value === 'approve') {
      await api(`/orders/${o.id}/approve`, {});
      toast(`Скидка в заказе №${o.id} подтверждена`, 'success');
    } else {
      if (!d.reason?.trim()) throw new Error('Укажите причину отмены');
      await api(`/orders/${o.id}/cancel`, { reason: d.reason });
      toast(`Заказ №${o.id} отменён, товар вернулся на остаток`, 'success');
    }
    closeModal();
    await loadOrders();
  });

  try {
    const items = await api(`/orders/${o.id}/items`);
    if (!$('#items', m)) return;
    const sum = (k) => items.reduce((s, i) => s + Number(i[k] ?? 0), 0);
    $('#items', m).innerHTML = table([
      { t: 'Товар', v: (i) => `${esc(i.product)} — ${esc(i.variant)}`, f: 'Итого' }, { t: 'Артикул', v: (i) => esc(i.sku) },
      { t: 'Кол-во', num: true, v: (i) => i.qty, f: sum('qty') }, { t: 'Прайс', num: true, v: (i) => money(i.list_price) },
      { t: 'Цена', num: true, v: (i) => money(i.sale_price) }, { t: 'Сумма', num: true, v: (i) => money(i.revenue), f: money(sum('revenue')) },
      ...(isOwner() ? [{ t: 'Закуп', num: true, v: (i) => money(i.unit_cost) },
        { t: 'Маржа', num: true, v: (i) => money(i.margin), f: money(sum('margin')) }] : []),
    ], items);
  } catch (x) { showError(x, $('#items', m)); }
}

// ---------- Область и населённый пункт клиента ----------
// Область — закрытый список; населённый пункт — подсказки из уже введённых, новый добавится сам.
// В городах республиканского значения (Алматы, Астана, Шымкент) пункт не нужен.
const regionFields = (p) => `
  <label class="field"><span>Область клиента *</span><select name="region_id" id="${p}-region">${opts(dicts.regions, '— выберите —')}</select></label>
  <label class="field" id="${p}-settle-f"><span>Населённый пункт</span><input name="settlement" id="${p}-settle" list="${p}-settle-list"
    maxlength="80" placeholder="Экибастуз, с. Ленинское…" autocomplete="off"><datalist id="${p}-settle-list"></datalist></label>`;
function bindRegion(root, p) {
  const region = $(`#${p}-region`, root);
  const sync = () => {
    const r = dicts.regions.find((x) => String(x.id) === region.value);
    $(`#${p}-settle-f`, root).hidden = !r || r.is_city;
    $(`#${p}-settle-list`, root).innerHTML = dicts.settlements.filter((x) => r && x.region_id === r.id)
      .map((x) => `<option value="${esc(x.name)}">`).join('');
  };
  region.addEventListener('change', sync);
  sync();
  return sync;
}
const regionText = (root, p) => {
  const r = dicts.regions.find((x) => String(x.id) === $(`#${p}-region`, root).value);
  return r ? [!r.is_city && $(`#${p}-settle`, root).value.trim(), r.name].filter(Boolean).join(', ') : '';
};

// ---------- Мастер нового заказа: Товары → Покупатель → Параметры ----------
// client — заполнить покупателя заранее (кнопка «Новый заказ» в карточке клиента)
// draft — восстановить черновик (после перезагрузки страницы)
// lead — заявка с сайта: из неё подставляются покупатель, город, товар с цветом, источник «Сайт» и комментарий
async function openCreate(client = null, draft = null, lead = null) {
  // dirty: сотрудник что-то ввёл в этом окне. До этого старый черновик не трогаем,
  // чтобы «Новый заказ» без ввода не стёр незавершённый заказ.
  const W = { step: 1, items: [], stock: [], pick: null, dirty: false };
  const m = openModal(`${modalHead('Создание заказа')}
    <form id="wiz" style="display:contents" autocomplete="off">
      <div class="modal-body">
        <div class="wizard-steps">${['Товары', 'Покупатель', 'Параметры'].map((t, i) => `
          <div class="wizard-step" data-step="${i + 1}"><div class="step-num">${i + 1}</div><div class="step-title">${t}</div></div>`).join('')}</div>

        <div class="wizard-panel" data-panel="1">
          ${isOwner() ? `<div class="form-grid"><label class="field"><span>Город продажи (склад)</span>
            <select name="city_id" id="w-city">${opts(dicts.cities)}</select></label></div>` : ''}
          <p><button type="button" class="btn btn-primary" id="w-catalog">🔍 Подобрать товар из каталога</button>
            <span class="muted">Цену и количество можно поменять прямо в таблице</span></p>
          <div class="table-wrap" id="w-items"></div>
        </div>

        <div class="wizard-panel" data-panel="2">
          <div class="form-grid">
            <label class="field"><span>Телефон *</span><div class="phone-input"><span>+7</span><input name="phone" id="w-phone" inputmode="tel" placeholder="(701) 123-45-67"></div>
              <span class="hint" id="w-client"></span></label>
            <label class="field"><span>Имя *</span><input name="first_name" id="w-first"></label>
            <label class="field"><span>Фамилия</span><input name="last_name" id="w-last"></label>
            ${regionFields('w')}
            <label class="field"><span>Откуда пришёл *</span><select name="source_id">${opts(dicts.sources, '— выберите —')}</select></label>
          </div>
          <input type="hidden" name="lead_id">
        </div>

        <div class="wizard-panel" data-panel="3">
          <div class="form-grid">
            <label class="field"><span>Оплата *</span><select name="payment_method_id">${opts(dicts.payment_methods, '— выберите —')}</select></label>
            <label class="field"><span>Доставка *</span><select name="delivery_method_id">${opts(dicts.delivery_methods, '— выберите —')}</select></label>
            <label class="field"><span>Дата продажи</span><input type="date" name="order_date" value="${today()}" max="${today()}"></label>
            ${isOwner() ? '<label class="field"><span>Ответственный</span><select name="manager_id" id="w-mgr"></select></label>'
              : `<label class="field"><span>Ответственный</span><input value="${esc(me.full_name)} · ${esc(me.city)}" disabled></label>`}
          </div>
          <label class="field"><span>Комментарий</span><textarea name="comment" rows="2"></textarea></label>
          <div id="w-summary" class="info-grid" style="margin-top:16px"></div>
        </div>
        <p class="error"></p>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" id="w-prev">← Назад</button>
        <button type="button" class="btn btn-primary" id="w-next">Далее →</button>
        <button type="submit" class="btn btn-success" id="w-save">✅ Оформить заказ</button>
      </div>
    </form>`, false, true);
  const form = $('#wiz', m);
  const err = $('.error', form);
  const syncRegion = bindRegion(m, 'w');
  const total = () => W.items.reduce((s, i) => s + i.qty * i.sale_price, 0);
  const bigDiscount = () => !can('discounts') && W.items.some((i) => i.sale_price < i.list_price * (1 - dicts.discount_pct / 100));

  // Черновик: сохраняем после каждого изменения; пустой мастер черновиком не считается
  const saveDraft = () => {
    if (!W.dirty) return;
    const fields = Object.fromEntries(new FormData(form));
    const filled = W.items.length || phoneDigits(fields.phone ?? '') || fields.first_name?.trim() || fields.comment?.trim();
    if (filled) storeDraft({ v: 1, at: Date.now(), step: W.step, items: W.items, fields }); else removeDraft();
  };
  const touched = () => { W.dirty = true; saveDraft(); };
  form.addEventListener('input', touched);
  form.addEventListener('change', touched);

  const renderItems = () => {
    $('#w-items', m).innerHTML = W.items.length ? table([
      { t: 'Товар', v: (i) => esc(i.name), f: 'Итого' }, { t: 'Артикул', v: (i) => esc(i.sku) },
      { t: 'Кол-во', num: true, v: (i) => `<input class="w-iq" data-i="${W.items.indexOf(i)}" type="number" min="1" value="${i.qty}" style="width:70px">`, f: W.items.reduce((s, i) => s + i.qty, 0) },
      { t: 'Прайс', num: true, v: (i) => money(i.list_price) },
      { t: 'Цена ₸', num: true, v: (i) => `<input class="w-ip" data-i="${W.items.indexOf(i)}" type="number" min="1" value="${i.sale_price}" style="width:110px">` },
      { t: 'Скидка', num: true, v: (i) => (i.sale_price < i.list_price ? fmt(100 - (i.sale_price / i.list_price) * 100, 1) + '%' : '—') },
      { t: 'Сумма', num: true, v: (i) => `<b>${money(i.qty * i.sale_price)}</b>`, f: money(total()) },
      { t: '', v: (i) => `<button type="button" class="link" data-rm="${W.items.indexOf(i)}">✕</button>` },
    ], W.items) + (bigDiscount() ? `<div class="banner" style="margin:12px">⚠️ Скидка больше ${dicts.discount_pct}% от прайса:
        заказ уйдёт на подтверждение руководителю</div>` : '')
      : '<p class="empty">Добавьте товары: нажмите «Подобрать товар из каталога»</p>';
    $$('[data-rm]', m).forEach((b) => b.addEventListener('click', () => { W.items.splice(Number(b.dataset.rm), 1); renderItems(); touched(); }));
    // Правка количества и цены в таблице; остаток проверяем по складу города продажи
    $$('.w-iq, .w-ip', m).forEach((inp) => inp.addEventListener('change', () => {
      const item = W.items[Number(inp.dataset.i)];
      const v = Math.round(Number(inp.value));
      const isQty = inp.classList.contains('w-iq');
      const left = (W.stock.find((s) => s.variant_id === item.variant_id)?.qty ?? 0) - inOrder(item.variant_id) + item.qty;
      if (!(v >= 1)) toast(isQty ? 'Количество — от 1' : 'Укажите цену', 'error');
      else if (isQty && v > left) toast(`«${item.name}»: в наличии только ${left} шт.`, 'error');
      else item[isQty ? 'qty' : 'sale_price'] = v;
      renderItems();
      touched();
    }));
  };

  // Добавить позицию в заказ (из каталога или заявки). Возвращает текст ошибки или ''
  const inOrder = (variantId) => W.items.filter((i) => i.variant_id === variantId).reduce((n, i) => n + i.qty, 0);
  const addToOrder = (s, qty, price) => {
    if (!(qty >= 1) || !(price >= 1)) return 'Укажите количество и цену';
    if (inOrder(s.variant_id) + qty > s.qty) return `«${s.product} — ${s.variant}»: в наличии только ${s.qty} шт.`;
    const same = W.items.find((i) => i.variant_id === s.variant_id && i.sale_price === price);
    if (same) same.qty += qty;
    else W.items.push({ variant_id: s.variant_id, name: `${s.product} — ${s.variant}`, sku: s.sku, qty, sale_price: price, list_price: Number(s.retail_price) });
    renderItems();
    touched();
    return '';
  };

  // Остатки всех городов грузим один раз; для заказа важен остаток города продажи
  const loadCity = async () => {
    const cityId = isOwner() ? $('#w-city', m).value : String(me.city_id);
    W.city = dicts.cities.find((c) => String(c.id) === cityId)?.name;
    if (isOwner()) {
      $('#w-mgr', m).innerHTML = '<option value="">Я (руководитель)</option>' +
        opts(dicts.users.filter((u) => u.role === 'manager' && String(u.city_id) === cityId));
    }
    W.all ??= (await api('/stock')).filter((r) => r.product_active !== false);
    // Цена города продажи (с акцией — цена со скидкой; она же прайс, как в базе), rrp — для зачёркнутой РРЦ
    W.stock = W.all.map((r) => {
      const cp = r.prices?.[cityId];
      return { ...r, qty: r.by_city[W.city] ?? 0, price: cp?.price ?? r.price, retail_price: cp?.price ?? r.price, rrp: cp?.rrp ?? r.price };
    });
    // Область клиента по умолчанию — область города продажи (если ещё не выбрана и не подставлена из базы)
    const home = dicts.settlements.find((x) => x.name === W.city);
    if (!form.region_id.value && home) {
      form.region_id.value = home.region_id;
      if (!form.settlement.value) form.settlement.value = home.name;
      syncRegion();
    }
    if (W.items.length) toast('Город изменён: список товаров очищен', '');
    W.items = [];
    renderItems();
    saveDraft();
  };
  if (isOwner()) $('#w-city', m).addEventListener('change', () => loadCity().catch((x) => showError(x, err)));

  // ---------- Каталог подбора: категории слева, поиск, остатки, «+ В заказ» ----------
  const C = { cat: '', search: '', only: true };
  $('#w-catalog', m).addEventListener('click', () => {
    const cm = $('#cat');
    // Колонки остатков: сначала город продажи, потом другие доступные города
    const catCities = [W.city, ...stockCities().map((c) => c.name).filter((n) => n !== W.city)];
    cm.innerHTML = `
      <div class="modal-header"><h2>Подбор товара · склад: ${esc(W.city)}</h2>
        <div class="cat-head-right"><span class="badge badge-blue" id="cat-count"></span>
          <button type="button" class="btn btn-primary btn-sm" data-close-cat>Готово</button></div>
        <button type="button" class="modal-close" data-close-cat>✕</button></div>
      <div class="catalog-body">
        <nav class="catalog-sidebar" id="cat-side"></nav>
        <div class="catalog-content">
          <div class="filters">
            <input id="cat-search" placeholder="🔍 Поиск по названию, цвету, артикулу..." style="flex:1;min-width:220px" value="${esc(C.search)}">
            <label style="display:flex;gap:6px;align-items:center;cursor:pointer;font-weight:600">
              <input type="checkbox" id="cat-only" ${C.only ? 'checked' : ''}> Только в наличии в ${esc(W.city)}</label>
          </div>
          <div class="table-wrap"><table><thead><tr><th>Фото</th><th>Товар</th><th class="num">Цена</th>
            ${catCities.map((c) => `<th class="num ${c === W.city ? 'city-main' : ''}">${esc(c)}</th>`).join('')}
            <th class="num">Кол-во</th><th></th></tr></thead><tbody id="cat-rows"></tbody></table></div>
        </div>
      </div>`;
    $('#cat-bg').classList.add('open');

    const words = () => C.search.toLowerCase().split(/\s+/).filter(Boolean);
    const visible = (s) => (!C.only || s.qty > 0) && words().every((w) => `${s.product} ${s.variant} ${s.sku}`.toLowerCase().includes(w));
    const render = () => {
      const pool = W.stock.filter(visible);
      $('#cat-side', cm).innerHTML = [{ id: '', name: 'Все товары' }, ...dicts.categories].map((c) => `
        <a href="#" class="nav-link-vertical ${String(c.id) === C.cat ? 'active' : ''}" data-cat="${c.id}">
          <span>${esc(c.name)}</span><span class="cnt">${pool.filter((s) => !c.id || s.category_id === c.id).length}</span></a>`).join('');
      const list = pool.filter((s) => !C.cat || String(s.category_id) === C.cat);
      $('#cat-rows', cm).innerHTML = list.length ? list.map((s) => {
        const left = s.qty - inOrder(s.variant_id);
        return `<tr data-vid="${s.variant_id}">
          <td>${thumb(s.image)}</td>
          <td><b>${esc(s.product)}</b>
            <div>${s.color_hex ? `<span class="color-dot" style="background:${esc(s.color_hex)}"></span>` : ''}${esc(s.variant)}
              · <span class="muted">${esc(s.sku)}</span></div></td>
          <td class="num">${s.rrp > s.price ? `<s class="muted">${money(s.rrp)}</s><br>` : ''}<b>${money(s.price)}</b></td>
          ${catCities.map((c) => (c === W.city
            ? `<td class="num city-main"><span class="badge ${s.qty > 0 ? 'badge-green' : 'badge-gray'}">${s.qty}</span></td>`
            : `<td class="num">${s.by_city[c] > 0 ? s.by_city[c] : '<span class="zero">0</span>'}</td>`)).join('')}
          <td class="num"><input class="cat-q" type="number" min="1" max="${left}" value="1" style="width:70px" ${left > 0 ? '' : 'disabled'}></td>
          <td><button type="button" class="btn btn-sm btn-primary cat-add" ${left > 0 ? '' : 'disabled'}>+ В заказ</button>
            ${inOrder(s.variant_id) ? `<div class="hint">✓ в заказе: ${inOrder(s.variant_id)}</div>` : ''}</td></tr>`;
      }).join('') : `<tr><td colspan="${5 + catCities.length}" class="empty">${C.only ? 'Нет в наличии — снимите галочку «Только в наличии», чтобы увидеть все товары' : 'Ничего не найдено'}</td></tr>`;
      $('#cat-count', cm).textContent = `В заказе: ${W.items.reduce((n, i) => n + i.qty, 0)} шт. · ${money(total())}`;
    };

    $('#cat-side', cm).addEventListener('click', (e) => {
      const a = e.target.closest('[data-cat]');
      if (!a) return;
      e.preventDefault();
      C.cat = a.dataset.cat;
      render();
    });
    $('#cat-search', cm).addEventListener('input', (e) => { C.search = e.target.value; render(); });
    $('#cat-only', cm).addEventListener('change', (e) => { C.only = e.target.checked; render(); });
    $('#cat-rows', cm).addEventListener('click', (e) => {
      if (!e.target.classList.contains('cat-add')) return;
      const tr = e.target.closest('tr');
      const s = W.stock.find((x) => x.variant_id === Number(tr.dataset.vid));
      const qty = Number($('.cat-q', tr).value);
      const problem = addToOrder(s, qty, Number(s.price));
      if (problem) return toast(problem, 'error');
      toast(`Добавлено: ${s.product} — ${s.variant}, ${qty} шт.`, 'success');
      render();
    });
    render();
    $('#cat-search', cm).focus();
  });

  // Проверка номера в базе: найденный клиент заполняет имя и фамилию, повторному — источник «Повторный клиент»
  let phoneTimer;
  let filledFrom = null; // какие имя/фамилию подставили автоматически — их можно заменить при смене номера
  const hint = $('#w-client', m);
  phoneMask($('#w-phone', m));
  $('#w-phone', m).addEventListener('input', () => {
    clearTimeout(phoneTimer);
    hint.textContent = '';
    const digits = phoneDigits($('#w-phone', m).value);
    if (digits.length !== 10) return;
    hint.textContent = '⏳ Проверяем номер…';
    phoneTimer = setTimeout(async () => {
      const c = await api('/clients/by-phone?phone=7' + digits).catch(() => undefined);
      if (phoneDigits($('#w-phone', m).value) !== digits) return; // номер успели изменить
      if (c === undefined) { hint.textContent = ''; return; }
      const first = $('#w-first', m), last = $('#w-last', m);
      if (!c) {
        hint.textContent = '🆕 Новый клиент — заполните имя';
        if (filledFrom && first.value === filledFrom.first && last.value === filledFrom.last) { first.value = ''; last.value = ''; }
        filledFrom = null;
        return first.focus();
      }
      first.value = c.first_name;
      last.value = c.last_name ?? '';
      filledFrom = { first: first.value, last: last.value };
      saveDraft(); // имя подставлено программно — событий ввода не было
      if (c.region_id) {
        form.region_id.value = c.region_id;
        form.settlement.value = c.settlement ?? '';
        syncRegion();
      }
      const repeat = [...form.source_id.options].find((o) => o.text === 'Повторный клиент');
      if (Number(c.orders) && repeat && !form.source_id.value) form.source_id.value = repeat.value;
      hint.textContent = `✅ Клиент есть в базе: заказов ${c.orders}, покупок на ${money(c.spent)}` +
        (c.last_order ? `, последняя ${new Date(c.last_order).toLocaleDateString('ru-RU')}` : '');
    }, 300);
  });

  // Проверка шага перед переходом дальше
  const check = (step) => {
    const d = Object.fromEntries(new FormData(form));
    if (step === 1 && !W.items.length) return 'Добавьте хотя бы один товар в заказ';
    if (step === 2) {
      if (phoneDigits(d.phone).length !== 10) return 'Телефон: нужно 10 цифр после +7';
      if (!d.first_name.trim()) return 'Укажите имя покупателя';
      if (!d.region_id) return 'Укажите область клиента';
      if (!d.source_id) return 'Укажите, откуда пришёл клиент';
    }
    if (step === 3 && !d.payment_method_id) return 'Укажите способ оплаты';
    if (step === 3 && !d.delivery_method_id) return 'Укажите способ доставки';
    return '';
  };
  const goStep = (step) => {
    err.textContent = '';
    for (let s = W.step; s < step; s++) {
      const problem = check(s);
      if (problem) { err.textContent = problem; step = s; break; }
    }
    W.step = step;
    $$('.wizard-step', m).forEach((h) => {
      const n = Number(h.dataset.step);
      h.classList.toggle('active', n === step);
      h.classList.toggle('completed', n < step);
    });
    $$('.wizard-panel', m).forEach((p) => p.classList.toggle('active', Number(p.dataset.panel) === step));
    $('#w-prev', m).hidden = step === 1;
    $('#w-next', m).hidden = step === 3;
    $('#w-save', m).hidden = step !== 3;
    saveDraft();
    if (step === 3) {
      const d = Object.fromEntries(new FormData(form));
      $('#w-summary', m).innerHTML = `
        <div><span>Товаров</span>${W.items.reduce((s, i) => s + i.qty, 0)} шт.</div>
        <div><span>Сумма</span><b>${money(total())}</b></div>
        <div><span>Покупатель</span>${esc([d.first_name, d.last_name].filter(Boolean).join(' '))}, +7 ${esc(d.phone)}</div>
        <div><span>Город клиента</span>${esc(regionText(m, 'w'))}</div>
        ${bigDiscount() ? '<div><span>Статус</span>⏳ уйдёт на подтверждение скидки</div>' : ''}`;
    }
  };
  $$('.wizard-step', m).forEach((h) => h.addEventListener('click', () => goStep(Number(h.dataset.step))));
  $('#w-prev', m).addEventListener('click', () => goStep(W.step - 1));
  $('#w-next', m).addEventListener('click', () => goStep(W.step + 1));

  onSubmit(form, async (d) => {
    if (W.step < 3) return goStep(W.step + 1); // Enter в поле не оформляет заказ раньше времени
    const problem = check(1) || check(2) || check(3);
    if (problem) throw new Error(problem);
    const body = {
      phone: '7' + phoneDigits(d.phone), first_name: d.first_name, last_name: d.last_name, comment: d.comment, order_date: d.order_date,
      source_id: Number(d.source_id), payment_method_id: Number(d.payment_method_id),
      delivery_method_id: Number(d.delivery_method_id), region_id: Number(d.region_id), settlement: d.settlement ?? '',
      items: W.items.map((i) => ({ variant_id: i.variant_id, qty: i.qty, sale_price: i.sale_price })),
    };
    if (isOwner()) {
      body.city_id = Number(d.city_id);
      if (d.manager_id) body.manager_id = Number(d.manager_id);
    }
    const { id } = await api('/orders', body);
    removeDraft(); // заказ оформлен — черновик больше не нужен
    closeModal();
    toast(`Заказ №${id} оформлен${bigDiscount() ? ' и ждёт подтверждения скидки' : ''}`, 'success');
    if (location.hash === '#orders' || !location.hash) await loadOrders(); else location.hash = '#orders';
  });

  goStep(1);
  if (client) {
    $('#w-phone', m).value = formatPhone(client.phone.slice(1));
    $('#w-phone', m).dispatchEvent(new Event('input')); // та же проверка по базе, что и при вводе
    // Новый покупатель из заявки с сайта: имя из заявки (если клиент найден в базе, проверка подставит своё)
    if (client.first_name && !$('#w-first', m).value) $('#w-first', m).value = client.first_name;
  }
  // Черновик: сначала город продажи (от него зависят остатки), потом товары, поля и шаг
  const cityField = $('#w-city', m);
  const startCity = draft?.fields.city_id ?? (lead?.city_id ? String(lead.city_id) : null);
  if (startCity && cityField && [...cityField.options].some((o) => o.value === startCity)) cityField.value = startCity;
  await loadCity().catch((x) => showError(x, err));
  $('.modal-header h2', m).insertAdjacentHTML('afterend', tourBtn('order_new'));
  autoTour('order_new');
  if (draft) {
    W.items = draft.items;
    renderItems();
    for (const [k, v] of Object.entries(draft.fields)) {
      const el = form.elements[k];
      if (el && !el.disabled && k !== 'city_id') el.value = v;
    }
    syncRegion();
    W.dirty = true;
    goStep(draft.step || 1);
    toast('Черновик заказа восстановлен', 'success');
    return;
  }
  if (lead) {
    form.lead_id.value = lead.id;
    const site = [...form.source_id.options].find((o) => o.text === 'Сайт');
    if (site) form.source_id.value = site.value;
    if (lead.message) form.comment.value = `С сайта: ${lead.message}`;
    const s = lead.variant_id && W.stock.find((x) => x.variant_id === lead.variant_id);
    if (s && s.qty > 0) addToOrder(s, 1, Number(s.price));
    else if (lead.variant_id) toast(`«${lead.product} — ${lead.variant}» нет в наличии в ${W.city}: подберите товар в каталоге`, 'error');
    W.dirty = true;
    saveDraft();
  }
}

// ================= Клиенты =================
const CL = { search: '', sort: 'recent' };
const showPhone = (p) => (p ? `+7 ${formatPhone(p.slice(1))}` : '');
const showDate = (d) => (d ? new Date(d).toLocaleDateString('ru-RU') : '—');

async function pageClients() {
  const rows = await api('/clients');
  main.innerHTML = `
    <div class="header"><h1>👤 Клиенты</h1>
      <div class="header-right">${seesOthers() ? 'Клиенты из доступных вам заказов' : 'Ваши клиенты'}: ${rows.length}</div></div>
    <div class="filters">
      <input id="cl-search" placeholder="Поиск (имя, телефон)..." style="width:280px" value="${esc(CL.search)}">
      <select id="cl-sort">${opts([{ id: 'recent', name: 'Сначала недавние покупки' }, { id: 'spent', name: 'Больше всего покупок' },
        { id: 'name', name: 'По имени' }])}</select>
    </div>
    <div class="table-wrap" id="cl-table"></div>`;
  $('#cl-sort').value = CL.sort;
  const render = () => {
    const s = CL.search.trim().toLowerCase();
    const digits = s.replace(/\D/g, '').replace(/^8(?=\d{10}$)/, '7');
    const list = rows.filter((r) => !s || `${r.first_name} ${r.last_name ?? ''}`.toLowerCase().includes(s) ||
      (digits.length >= 3 && r.phone.includes(digits)));
    if (CL.sort === 'spent') list.sort((a, b) => b.spent - a.spent);
    if (CL.sort === 'name') list.sort((a, b) => `${a.first_name} ${a.last_name}`.localeCompare(`${b.first_name} ${b.last_name}`, 'ru'));
    $('#cl-table').innerHTML = table([
      { t: 'Клиент', v: (r) => `<b>${esc([r.first_name, r.last_name].filter(Boolean).join(' '))}</b>` },
      { t: 'Телефон', v: (r) => esc(showPhone(r.phone)) }, { t: 'Город', v: (r) => esc(r.city) },
      { t: 'Откуда пришёл', v: (r) => esc(r.first_source ?? '—') },
      { t: 'Заказов', num: true, v: (r) => r.orders }, { t: 'Сумма покупок', num: true, v: (r) => `<b>${money(r.spent)}</b>` },
      { t: 'Последняя покупка', v: (r) => showDate(r.last_order) }, { t: 'Добавлен', v: (r) => showDate(r.created_at) },
      ...(seesOthers() ? [{ t: 'Кто завёл', v: (r) => esc(r.created_by_name ?? '—') }] : []),
    ], list, (r) => `class="click" data-id="${r.id}"`);
    $$('#cl-table tr[data-id]').forEach((tr) => tr.addEventListener('click', () => openClient(tr.dataset.id).catch((x) => showError(x))));
  };
  $('#cl-search').addEventListener('input', (e) => { CL.search = e.target.value; render(); });
  $('#cl-sort').addEventListener('change', (e) => { CL.sort = e.target.value; render(); });
  render();
}

// Карточка клиента: данные, статистика, история заказов, новый заказ
async function openClient(id) {
  const c = await api('/clients/' + id);
  const name = [c.first_name, c.last_name].filter(Boolean).join(' ');
  const m = openModal(`${modalHead(`👤 ${esc(name)}`)}
    <form id="cf" style="display:contents" autocomplete="off"><div class="modal-body">
      <div class="form-grid">
        <label class="field"><span>Имя *</span><input name="first_name" value="${esc(c.first_name)}"></label>
        <label class="field"><span>Фамилия</span><input name="last_name" value="${esc(c.last_name)}"></label>
        <label class="field"><span>Телефон${isOwner() ? '' : ' (меняет руководитель)'}</span>
          <div class="phone-input"><span>+7</span><input name="phone" id="cf-phone" inputmode="tel" value="${esc(formatPhone(c.phone.slice(1)))}" ${isOwner() ? '' : 'disabled'}></div></label>
        ${regionFields('cf')}
      </div>
      <div class="info-grid">
        <div><span>Заказов</span>${c.orders}</div>
        <div><span>Сумма покупок</span><b>${money(c.spent)}</b></div>
        <div><span>Средний чек</span>${money(Number(c.orders) ? c.spent / c.orders : 0)}</div>
        <div><span>Последняя покупка</span>${showDate(c.last_order)}</div>
        <div><span>Филиал, где завели</span>${esc(c.branch_city ?? '—')}</div>
        <div><span>Откуда пришёл впервые</span>${esc(c.first_source ?? '—')}</div>
        <div><span>Добавлен</span>${showDate(c.created_at)}${c.created_by_name ? ', ' + esc(c.created_by_name) : ''}</div>
      </div>
      <h3 class="section-title">История заказов</h3>
      <div class="table-wrap">${table([
        { t: '№', v: (o) => `<b>${o.id}</b>` }, { t: 'Дата', v: (o) => esc(o.order_date) }, { t: 'Город', v: (o) => esc(o.city) },
        { t: 'Менеджер', v: (o) => esc(o.manager) }, { t: 'Доставка', v: (o) => esc(o.delivery_method ?? '—') },
        { t: 'Шт.', num: true, v: (o) => o.items_qty },
        { t: 'Сумма', num: true, v: (o) => `<b>${money(o.total)}</b>` }, { t: 'Статус', v: (o) => badge(o.status) },
      ], c.history, (o) => `class="click" data-order="${o.id}"`)}</div>
      <p class="error"></p>
    </div>
    <div class="modal-footer">
      <button type="button" class="btn btn-success" id="cf-order" style="margin-right:auto">➕ Новый заказ для клиента</button>
      <button type="button" class="btn" data-close>Закрыть</button>
      <button type="submit" class="btn btn-primary">💾 Сохранить</button>
    </div></form>`);
  if (isOwner()) phoneMask($('#cf-phone', m));
  $('#cf-region', m).value = c.region_id ?? '';
  $('#cf-settle', m).value = c.settlement ?? '';
  bindRegion(m, 'cf');
  $('#cf-order', m).addEventListener('click', () => openCreate(c));
  $$('[data-order]', m).forEach((tr) => tr.addEventListener('click', () => openOrder(c.history.find((o) => o.id === tr.dataset.order))));
  onSubmit($('#cf', m), async (d) => {
    const body = { first_name: d.first_name, last_name: d.last_name, region_id: d.region_id ? Number(d.region_id) : null, settlement: d.settlement ?? '' };
    if (isOwner()) {
      if (phoneDigits(d.phone).length !== 10) throw new Error('Телефон: нужно 10 цифр после +7');
      body.phone = '7' + phoneDigits(d.phone);
    }
    await api('/clients/' + id, body);
    toast('Данные клиента сохранены', 'success');
    closeModal();
    if (location.hash === '#clients') route();
  });
}

// ================= Дашборд =================
const D = { quick: 'month', from: '', to: '', city: '' };
let charts = [];

function quickPeriod(kind) {
  const d = new Date();
  const t = today();
  return {
    today: [t, t], yesterday: [shiftDays(1), shiftDays(1)], '7days': [shiftDays(6), t], '30days': [shiftDays(29), t],
    year: [`${d.getFullYear()}-01-01`, t],
  }[kind] ?? [iso(new Date(d.getFullYear(), d.getMonth(), 1)), t];
}

async function pageDashboard() {
  if (D.quick !== 'custom') [D.from, D.to] = quickPeriod(D.quick);
  main.innerHTML = `
    <div class="header"><h1>📈 Дашборд продаж${cityTitle()}</h1></div>
    <div class="filter-bar">
      <label class="filter-group"><span>Быстрый период</span><select id="d-quick">
        ${opts([{ id: 'month', name: 'Текущий месяц' }, { id: 'today', name: 'Сегодня' }, { id: 'yesterday', name: 'Вчера' },
          { id: '7days', name: 'Последние 7 дней' }, { id: '30days', name: 'Последние 30 дней' }, { id: 'year', name: 'Текущий год' },
          { id: 'custom', name: 'Свой период' }])}</select></label>
      <label class="filter-group"><span>Дата с</span><input type="date" id="d-from" value="${D.from}"></label>
      <label class="filter-group"><span>Дата по</span><input type="date" id="d-to" value="${D.to}"></label>
      ${isOwner() ? `<label class="filter-group"><span>Город</span><select id="d-city">${opts(dicts.cities, 'Все города')}</select></label>` : ''}
      <button class="btn btn-primary" id="d-load">🔄 Обновить</button>
    </div>
    <div id="dash"><p class="empty">Загрузка…</p></div>`;
  $('#d-quick').value = D.quick;
  if (isOwner()) $('#d-city').value = D.city;
  $('#d-quick').addEventListener('change', (e) => {
    D.quick = e.target.value;
    if (D.quick !== 'custom') { [D.from, D.to] = quickPeriod(D.quick); $('#d-from').value = D.from; $('#d-to').value = D.to; loadDash(); }
  });
  for (const k of ['from', 'to']) {
    $('#d-' + k).addEventListener('change', (e) => { D[k] = e.target.value; D.quick = 'custom'; $('#d-quick').value = 'custom'; });
  }
  $('#d-city')?.addEventListener('change', (e) => { D.city = e.target.value; loadDash(); });
  $('#d-load').addEventListener('click', loadDash);
  await loadDash();
}

async function loadDash() {
  if (!D.from || !D.to) return toast('Укажите период', 'error');
  let r;
  try { r = await api(`/dashboard?from=${D.from}&to=${D.to}${D.city ? '&city_id=' + D.city : ''}`); } catch (x) { return showError(x); }
  const el = $('#dash');
  if (!el) return;
  charts.forEach((c) => c.destroy());
  charts = [];

  const cur = r.kpi.find((k) => k.cur) ?? {};
  const prev = r.kpi.find((k) => !k.cur) ?? {};
  // Изменение к прошлому периоду; для отмен рост — плохо
  const delta = (k, inverse = false) => {
    const a = Number(cur[k] ?? 0), b = Number(prev[k] ?? 0);
    if (!b) return '<div class="kpi-delta kd-flat">нет данных за прошлый период</div>';
    const pct = ((a - b) / b) * 100;
    const good = inverse ? pct < 0 : pct > 0;
    return `<div class="kpi-delta ${pct === 0 ? 'kd-flat' : good ? 'kd-good' : 'kd-bad'}">${pct > 0 ? '▲' : pct < 0 ? '▼' : '•'} ${fmt(Math.abs(pct), 1)}% к прошлому периоду</div>`;
  };
  const kpi = (color, title, value, sub, d) => `<div class="kpi-card" style="border-top:4px solid ${color}">
    <div class="kpi-title">${title}</div><div class="kpi-value">${value}</div><div class="kpi-sub">${sub}</div>${d}</div>`;
  const days = (Date.parse(D.to) - Date.parse(D.from)) / 864e5 + 1;
  const prevFrom = new Date(Date.parse(D.from) - days * 864e5).toISOString().slice(0, 10);
  const prevTo = new Date(Date.parse(D.from) - 864e5).toISOString().slice(0, 10);
  const orders = Number(cur.orders ?? 0);

  // Карточка с переключателем «График / Таблица»
  const box = (id, col, title, tableHtml, withChart = true) => `
    <div class="chart-box ${col}">
      <div class="chart-head"><div class="chart-title">${title}</div>
        ${withChart && window.ApexCharts ? `<div class="card-tabs" data-box="${id}">
          <button class="card-tab active" data-view="chart">📊 График</button><button class="card-tab" data-view="table">📋 Таблица</button></div>` : ''}</div>
      ${withChart && window.ApexCharts ? `<div id="c-${id}" style="min-height:320px"></div>` : ''}
      <div class="table-scroll" id="t-${id}" ${withChart && window.ApexCharts ? 'hidden' : ''}>${tableHtml}</div>
    </div>`;
  const sumOf = (rows, k) => rows.reduce((s, x) => s + Number(x[k] ?? 0), 0);
  const marginCols = (rows) => (isOwner() ? [{ t: 'Маржа', num: true, v: (x) => money(x.margin), f: money(sumOf(rows, 'margin')) }] : []);

  el.innerHTML = `
    <div class="kpi-grid">
      ${kpi('var(--blue)', '💰 ВЫРУЧКА', money(cur.revenue), `${fmt(cur.qty)} шт. продано`, delta('revenue'))}
      ${kpi('var(--info)', '📦 ЗАКАЗОВ', fmt(orders), `Средний чек: ${money(orders ? cur.revenue / orders : 0)}`, delta('orders'))}
      ${isOwner() ? kpi('var(--green)', '📊 МАРЖА', money(cur.margin),
        `${cur.revenue > 0 ? fmt((cur.margin / cur.revenue) * 100, 1) : 0}% от выручки`, delta('margin')) : ''}
      ${kpi('var(--red)', '❌ ОТМЕНЕНО', fmt(cur.cancelled), `Упущено: ${money(cur.cancelled_sum)}`, delta('cancelled', true))}
      ${Number(cur.pending) ? kpi('var(--yellow)', '⏳ ЖДУТ ПОДТВЕРЖДЕНИЯ', fmt(cur.pending), 'заказы с большой скидкой', '') : ''}
    </div>
    <p class="muted" style="margin:-12px 0 16px 4px">Сравнение с периодом ${prevFrom} — ${prevTo}. Отменённые заказы в выручку не входят.</p>
    <div class="charts-grid">
      ${box('daily', 'col-8', '📊 Динамика выручки и заказов по дням', table([
        { t: 'Дата', v: (x) => esc(x.day), f: 'Итого' }, { t: 'Заказов', num: true, v: (x) => x.orders, f: sumOf(r.daily, 'orders') },
        { t: 'Отменено', num: true, v: (x) => x.cancelled, f: sumOf(r.daily, 'cancelled') },
        { t: 'Выручка', num: true, v: (x) => money(x.revenue), f: money(sumOf(r.daily, 'revenue')) }], r.daily))}
      ${box('sources', 'col-4', '🎯 Продажи по источникам', table([
        { t: 'Источник', v: (x) => esc(x.name) }, { t: 'Заказов', num: true, v: (x) => x.orders },
        { t: 'Доля', num: true, v: (x) => fmt((x.revenue / (sumOf(r.sources, 'revenue') || 1)) * 100, 1) + '%' },
        { t: 'Выручка', num: true, v: (x) => money(x.revenue) }], r.sources))}
    </div>
    <div class="charts-grid">
      ${box('products', 'col-6', '🏆 ТОП-10 товаров', table([
        { t: 'Товар', v: (x) => esc(x.name) }, { t: 'Артикул', v: (x) => esc(x.sku) },
        { t: 'Шт.', num: true, v: (x) => x.qty }, { t: 'Выручка', num: true, v: (x) => money(x.revenue) },
        ...(isOwner() ? [{ t: 'Маржа', num: true, v: (x) => money(x.margin) }] : [])], r.products))}
      ${box('cities', 'col-6', '🌍 Продажи по городам', table([
        { t: 'Город', v: (x) => esc(x.name), f: 'Итого' }, { t: 'Заказов', num: true, v: (x) => x.orders, f: sumOf(r.cities, 'orders') },
        { t: 'Выручка', num: true, v: (x) => money(x.revenue), f: money(sumOf(r.cities, 'revenue')) }, ...marginCols(r.cities),
        { t: 'Упущено при отмене', num: true, v: (x) => money(x.cancelled_sum), f: money(sumOf(r.cities, 'cancelled_sum')) }], r.cities))}
    </div>
    ${box('managers', 'col-12', '💼 Показатели менеджеров', table([
      { t: 'Менеджер', v: (x) => esc(x.name), f: 'Итого' }, { t: 'Город', v: (x) => esc(x.city) },
      { t: 'Всего заказов', num: true, v: (x) => x.total, f: sumOf(r.managers, 'total') },
      { t: 'Проведено', num: true, v: (x) => x.orders, f: sumOf(r.managers, 'orders') },
      { t: 'Отменено', num: true, v: (x) => x.cancelled, f: sumOf(r.managers, 'cancelled') },
      { t: 'Упущено', num: true, v: (x) => money(x.cancelled_sum), f: money(sumOf(r.managers, 'cancelled_sum')) },
      { t: 'Средний чек', num: true, v: (x) => money(Number(x.orders) ? x.revenue / x.orders : 0) },
      { t: 'Выручка', num: true, v: (x) => `<b>${money(x.revenue)}</b>`, f: money(sumOf(r.managers, 'revenue')) }, ...marginCols(r.managers),
    ], r.managers), false)}`;

  $$('.card-tabs', el).forEach((tabs) => tabs.addEventListener('click', (e) => {
    const view = e.target.dataset.view;
    if (!view) return;
    $$('.card-tab', tabs).forEach((b) => b.classList.toggle('active', b === e.target));
    $('#c-' + tabs.dataset.box).hidden = view !== 'chart';
    $('#t-' + tabs.dataset.box).hidden = view !== 'table';
  }));

  if (!window.ApexCharts) return;
  const base = { chart: { fontFamily: 'Inter, sans-serif', toolbar: { show: false }, height: 320 }, dataLabels: { enabled: false },
    noData: { text: 'Нет данных за период' }, colors: ['#4f46e5', '#10b981', '#f59e0b', '#ef4444', '#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6'] };
  const moneyAxis = { labels: { formatter: (v) => fmt(v) } };
  const draw = (id, o) => { const c = new ApexCharts($('#c-' + id), { ...base, ...o, chart: { ...base.chart, ...o.chart } }); c.render(); charts.push(c); };
  draw('daily', {
    chart: { type: 'line' }, stroke: { width: [0, 3], curve: 'smooth' },
    series: [{ name: 'Выручка, ₸', type: 'column', data: r.daily.map((x) => Number(x.revenue)) },
      { name: 'Заказов', type: 'line', data: r.daily.map((x) => Number(x.orders)) }],
    labels: r.daily.map((x) => x.day), yaxis: [{ ...moneyAxis, title: { text: '₸' } }, { opposite: true, title: { text: 'Заказы' } }],
  });
  draw('sources', {
    chart: { type: 'donut' }, series: r.sources.map((x) => Number(x.revenue)), labels: r.sources.map((x) => x.name),
    legend: { position: 'bottom' }, tooltip: { y: { formatter: money } },
  });
  draw('products', {
    chart: { type: 'bar' }, plotOptions: { bar: { horizontal: true, borderRadius: 4 } },
    series: [{ name: 'Выручка', data: r.products.map((x) => Number(x.revenue)) }],
    xaxis: { categories: r.products.map((x) => x.name), labels: { formatter: (v) => fmt(v) } }, tooltip: { y: { formatter: money } },
  });
  draw('cities', {
    chart: { type: 'bar', stacked: false }, plotOptions: { bar: { borderRadius: 4 } }, colors: ['#10b981', '#ef4444'],
    series: [{ name: 'Выручка', data: r.cities.map((x) => Number(x.revenue)) },
      { name: 'Упущено при отмене', data: r.cities.map((x) => Number(x.cancelled_sum)) }],
    xaxis: { categories: r.cities.map((x) => x.name) }, yaxis: moneyAxis, tooltip: { y: { formatter: money } },
  });
}

// ================= Товары (ассортимент) =================
const P = { search: '', category: '', status: '' };
const TR = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm',
  н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y',
  ь: '', э: 'e', ю: 'yu', я: 'ya', ә: 'a', ғ: 'g', қ: 'k', ң: 'n', ө: 'o', ұ: 'u', ү: 'u', һ: 'h', і: 'i' };
// Адрес страницы на сайте из названия: «Стул Bern» → stul-bern
const slugify = (s) => [...s.toLowerCase()].map((c) => TR[c] ?? c).join('').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const thumb = (url) => (url ? `<img class="thumb" src="${esc(url)}" alt="">` : '<span class="thumb">🛋</span>');
let reloadProducts = null; // перерисовать список после правки в карточке

// Готов к сайту: есть фото, описание (краткое или полное) и отмечено «Показывать на сайте»
const siteReady = (r) => r.published && !!r.image && r.has_text;

async function pageProducts() {
  const rows = await api('/products');
  main.innerHTML = `
    <div class="header">
      ${can('products') ? `<button class="btn btn-primary btn-sm" id="p-new">➕ Новый товар</button>
      <button class="btn btn-sm" id="p-cat">📁 Новая категория</button>` : '<h1>🛋 Товары</h1>'}
      <div class="header-right">Товаров: ${rows.length}. Поступление на склад — в разделе «🚚 Закупки»</div>
    </div>
    <div class="filters">
      <input id="p-search" placeholder="Поиск (название, адрес)..." style="width:260px" value="${esc(P.search)}">
      <select id="p-category">${opts(dicts.categories, 'Категория: Все')}</select>
      <select id="p-status">${opts([{ id: 'site', name: 'На сайте' }, { id: 'hidden', name: 'Скрыт с сайта' }, { id: 'off', name: 'Снят с продажи' }, { id: 'notready', name: 'Не готов к сайту' }], 'Статус: Все')}</select>
    </div>
    <div class="table-wrap" id="p-table"></div>`;
  $('#p-category').value = P.category;
  $('#p-status').value = P.status;
  const render = () => {
    const s = P.search.trim().toLowerCase();
    const list = rows.filter((r) => (!s || `${r.name} ${r.slug}`.toLowerCase().includes(s)) &&
      (!P.category || String(r.category_id) === P.category) &&
      (!P.status || (P.status === 'off' ? !r.active : P.status === 'notready' ? r.active && !siteReady(r)
        : r.active && (P.status === 'site') === r.published)));
    $('#p-table').innerHTML = table([
      { t: 'Фото', v: (r) => thumb(r.image) },
      { t: 'Название', v: (r) => `<b>${esc(r.name)}</b><div class="muted">/${esc(r.slug)}</div>` },
      { t: 'Категория', v: (r) => esc(r.category) }, { t: 'Цена', num: true, v: (r) => money(r.retail_price) },
      { t: 'Вариантов', num: true, v: (r) => r.variants }, { t: 'Остаток', num: true, v: (r) => (r.stock > 0 ? r.stock : `<span class="zero">0</span>`) },
      { t: 'Статус', v: (r) => (!r.active ? badgeOf('Снят с продажи', 'red') : r.published ? badgeOf('На сайте', 'green') : badgeOf('Скрыт с сайта', 'gray'))
        + (r.active && !r.image ? ' ' + badgeOf('Нет фото', 'gray') : '') + (r.active && !r.has_text ? ' ' + badgeOf('Нет описания', 'gray') : '')
        + (r.active && r.preorder !== 'off' ? ' ' + badgeOf(r.preorder === 'always' ? '🕒 Предзаказ' : '🕒 Предзаказ, когда нет', 'yellow') : '') },
    ], list, (r) => `class="click" data-id="${r.id}"`);
    $$('#p-table tr[data-id]').forEach((tr) => tr.addEventListener('click', () => openProduct(Number(tr.dataset.id))));
  };
  $('#p-search').addEventListener('input', (e) => { P.search = e.target.value; render(); });
  $('#p-category').addEventListener('change', (e) => { P.category = e.target.value; render(); });
  $('#p-status').addEventListener('change', (e) => { P.status = e.target.value; render(); });
  $('#p-new')?.addEventListener('click', () => openProduct(null));
  $('#p-cat')?.addEventListener('click', openCategory);
  reloadProducts = () => { if (location.hash === '#products') route(); };
  render();
}
const badgeOf = (text, color) => `<span class="badge badge-${color}">${text}</span>`;

function openCategory() {
  const m = openModal(`${modalHead('Новая категория')}
    <form id="f" style="display:contents" autocomplete="off"><div class="modal-body"><div class="form-grid">
      <label class="field"><span>Название *</span><input name="name" id="c-name" required></label>
      <label class="field"><span>Адрес на сайте *</span><input name="slug" id="c-slug" required></label>
    </div><p class="error"></p></div>
    <div class="modal-footer"><button type="button" class="btn" data-close>Отмена</button><button type="submit" class="btn btn-primary">Добавить</button></div></form>`, true);
  $('#c-name', m).addEventListener('input', (e) => { $('#c-slug', m).value = slugify(e.target.value); });
  onSubmit($('#f', m), async (d) => {
    await api('/categories', d);
    dicts = await api('/dicts');
    closeModal();
    toast(`Категория «${d.name}» добавлена`, 'success');
    reloadProducts?.();
  });
}

// Поля карточки: «Характеристики» пишутся строками «Название: значение»
function productForm(p, create) {
  const priceLocked = !create && !can('products');
  const attrs = Object.entries(p.attributes ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n');
  return `
    <div class="form-grid">
      <label class="field"><span>Название *</span><input name="name" id="pf-name" value="${esc(p.name)}"></label>
      <label class="field"><span>Адрес на сайте *</span><input name="slug" id="pf-slug" value="${esc(p.slug)}" placeholder="stul-bern"></label>
      <label class="field"><span>Категория *</span><select name="category_id" id="pf-cat">${opts(dicts.categories)}</select></label>
      <label class="field"><span>Цена, ₸ *${priceLocked ? ' (меняет руководитель)' : ''}</span>
        <input name="retail_price" type="number" min="1" value="${esc(p.retail_price)}" ${priceLocked ? 'disabled' : ''}></label>
    </div>
    <div class="form-grid">
      <label class="field"><span>Ширина, см</span><input name="width_cm" type="number" min="1" value="${esc(p.width_cm)}"></label>
      <label class="field"><span>Глубина, см</span><input name="depth_cm" type="number" min="1" value="${esc(p.depth_cm)}"></label>
      <label class="field"><span>Высота, см</span><input name="height_cm" type="number" min="1" value="${esc(p.height_cm)}"></label>
    </div>
    <div class="form-grid" style="grid-template-columns:1fr 1fr">
      <label class="field"><span>Кратко (для каталога)</span><textarea name="short_description" rows="2">${esc(p.short_description)}</textarea></label>
      <label class="field"><span>Характеристики — каждая с новой строки: «Обивка: велюр»</span><textarea name="attributes" rows="2">${esc(attrs)}</textarea></label>
    </div>
    <label class="field" style="margin-bottom:16px"><span>Полное описание</span><textarea name="description" rows="4">${esc(p.description)}</textarea></label>
    <div class="form-grid">
      <label class="field"><span>SEO-заголовок</span><input name="seo_title" value="${esc(p.seo_title)}"></label>
      <label class="field"><span>SEO-описание</span><input name="seo_description" value="${esc(p.seo_description)}"></label>
    </div>
    <details class="kk-block" ${p.name_kk ? '' : 'open'}><summary>🇰🇿 Казахская версия сайта${p.name_kk ? '' : ' — не заполнена, сайт покажет русский текст'}</summary>
      <div class="form-grid" style="grid-template-columns:1fr 1fr">
        <label class="field"><span>Атауы (название)</span><input name="name_kk" value="${esc(p.name_kk)}"></label>
        <label class="field"><span>Қысқаша (кратко)</span><input name="short_description_kk" value="${esc(p.short_description_kk)}"></label>
      </div>
      <div class="form-grid" style="grid-template-columns:1fr 1fr">
        <label class="field"><span>Сипаттамасы (описание)</span><textarea name="description_kk" rows="3">${esc(p.description_kk)}</textarea></label>
        <label class="field"><span>Характеристики: «Қаптамасы: мата»</span><textarea name="attributes_kk" rows="3">${esc(Object.entries(p.attributes_kk ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n'))}</textarea></label>
      </div>
      <div class="form-grid">
        <label class="field"><span>SEO-заголовок (каз.)</span><input name="seo_title_kk" value="${esc(p.seo_title_kk)}"></label>
        <label class="field"><span>SEO-описание (каз.)</span><input name="seo_description_kk" value="${esc(p.seo_description_kk)}"></label>
      </div>
    </details>
    <details class="kk-block" ${p.preorder && p.preorder !== 'off' ? 'open' : ''}><summary>🕒 Предзаказ${p.preorder === 'always' ? ' — включён' : p.preorder === 'no_stock' ? ' — когда нет в наличии' : ''}</summary>
      <div class="form-grid">
        <label class="field"><span>Предзаказ на сайте</span><select name="preorder">
          ${[['off', 'Выключен'], ['always', 'Всегда (новинка ещё в пути)'], ['no_stock', 'Когда цвета нет ни в одном салоне']]
            .map(([k, t]) => `<option value="${k}" ${(p.preorder ?? 'off') === k ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
        <label class="field"><span>Ожидаемое поступление</span><input type="date" name="preorder_date" value="${esc(p.preorder_date)}"></label>
        <label class="field"><span>Условия (необязательно)</span><input name="preorder_note" maxlength="300" value="${esc(p.preorder_note)}" placeholder="Предоплата 30%"></label>
        <label class="field"><span>Шарттары (каз.)</span><input name="preorder_note_kk" maxlength="300" value="${esc(p.preorder_note_kk)}" placeholder="30% алдын ала төлем"></label>
      </div>
      <p class="muted" style="margin:0">На сайте: значок «Предзаказ», дата и кнопка «Оформить предзаказ»; заявка придёт с пометкой «Предзаказ».
        Заказ оформляется как обычно, когда товар поступил на склад.</p>
    </details>
    <div class="row-checks">
      <label><input type="checkbox" name="published" ${p.published ? 'checked' : ''}> Показывать на сайте</label>
      <label><input type="checkbox" name="active" ${p.active !== false ? 'checked' : ''}> В продаже</label>
    </div>`;
}

function readProduct(form) {
  const d = Object.fromEntries(new FormData(form));
  const n = (v) => (v === '' || v === undefined ? null : Number(v));
  const s = (v) => (v?.trim() ? v.trim() : null);
  const parseAttrs = (text) => {
    const out = {};
    for (const line of (text ?? '').split('\n')) {
      const i = line.indexOf(':');
      if (i > 0 && line.slice(i + 1).trim()) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return out;
  };
  const attributes = parseAttrs(d.attributes);
  const p = {
    name: d.name.trim(), slug: d.slug.trim(), category_id: Number(d.category_id),
    width_cm: n(d.width_cm), depth_cm: n(d.depth_cm), height_cm: n(d.height_cm),
    short_description: s(d.short_description), description: s(d.description), attributes,
    seo_title: s(d.seo_title), seo_description: s(d.seo_description),
    name_kk: s(d.name_kk), short_description_kk: s(d.short_description_kk), description_kk: s(d.description_kk),
    attributes_kk: parseAttrs(d.attributes_kk), seo_title_kk: s(d.seo_title_kk), seo_description_kk: s(d.seo_description_kk),
    published: d.published === 'on', active: d.active === 'on',
    preorder: d.preorder, preorder_date: d.preorder_date || null, preorder_note: s(d.preorder_note), preorder_note_kk: s(d.preorder_note_kk),
  };
  if (d.retail_price !== undefined) p.retail_price = Number(d.retail_price); // поле заблокировано у менеджера при правке
  if (!p.name) throw new Error('Укажите название');
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(p.slug)) throw new Error('Адрес на сайте: латиница, цифры и дефисы, например stul-bern');
  if (d.retail_price !== undefined && !(p.retail_price >= 1)) throw new Error('Укажите цену');
  return p;
}

const bindSlug = (m, create) => {
  // Адрес сам заполняется из названия, пока его не правили руками
  let touched = !create;
  $('#pf-slug', m).addEventListener('input', () => { touched = true; });
  $('#pf-name', m).addEventListener('input', (e) => { if (!touched) $('#pf-slug', m).value = slugify(e.target.value); });
};

async function openProduct(id, tab = 'main') {
  if (id === null) {
    const m = openModal(`${modalHead('Новый товар')}
      <form id="pf" style="display:contents" autocomplete="off"><div class="modal-body">
        ${productForm({ published: false, active: true }, true)}
        <h3 class="section-title">Первый вариант (цвет / обивка)</h3>
        <div class="form-grid">
          <label class="field"><span>Артикул *</span><input name="v_sku" placeholder="BRN-GRN"></label>
          <label class="field"><span>Название варианта *</span><input name="v_name" value="Стандарт"></label>
          <label class="field"><span>Цвет (для сайта)</span><input name="v_color" type="color" value="#8a8a8a"></label>
          ${isOwner() ? '<label class="field"><span>Закуп, ₸</span><input name="v_cost" type="number" min="0"></label>' : ''}
        </div>
        <p class="muted">Фото, остальные цвета и закуп можно добавить сразу после сохранения.</p>
        <p class="error"></p>
      </div>
      <div class="modal-footer"><button type="button" class="btn" data-close>Отмена</button>
        <button type="submit" class="btn btn-primary">💾 Создать товар</button></div></form>`);
    bindSlug(m, true);
    onSubmit($('#pf', m), async (d) => {
      const p = readProduct($('#pf', m));
      if (!d.v_sku.trim() || !d.v_name.trim()) throw new Error('Укажите артикул и название варианта');
      const v = { sku: d.v_sku.trim(), name: d.v_name.trim(), color_hex: d.v_name.trim() === 'Стандарт' ? null : d.v_color };
      if (d.v_cost) v.cost = Number(d.v_cost);
      const { id: newId } = await api('/products', { ...p, variants: [v] });
      toast(`Товар «${p.name}» создан. Добавьте фото`, 'success');
      reloadProducts?.();
      await openProduct(newId, 'photos');
    });
    return;
  }

  const p = await api('/products/' + id);
  const vName = (vid) => p.variants.find((v) => v.id === vid)?.name;
  const tabs = [['main', 'Основное'], ['variants', `Варианты (${p.variants.length})`], ['prices', `Цены по городам${p.promotions.some((x) => x.status === 'running') ? ' 🏷' : ''}`],
    ['photos', `Фото (${p.images.length})`]];
  const priceLock = can('products') ? '' : 'disabled';
  const m = openModal(`${modalHead(`${esc(p.name)} ${p.active ? '' : badgeOf('Снят с продажи', 'red')}`)}
    <div class="modal-body">
      ${p.active ? `<div class="row-checks" style="margin-bottom:12px"><b>Сайт:</b>
        ${[[p.images.length, `Фото (${p.images.length})`], [p.short_description || p.description, 'Описание'], [p.published, 'Показывать на сайте']]
          .map(([ok, t]) => `<span>${ok ? '✅' : '❌'} ${t}</span>`).join('')}
        ${p.published ? '' : '<button type="button" class="btn btn-primary btn-sm" id="p-publish">🌐 Опубликовать</button>'}</div>` : ''}
      <div class="card-tabs" style="margin-bottom:16px">${tabs.map(([k, t]) => `<button class="card-tab ${k === tab ? 'active' : ''}" data-tab="${k}">${t}</button>`).join('')}</div>

      <form id="pf" data-panel="main" autocomplete="off" ${tab === 'main' ? '' : 'hidden'}>
        ${productForm(p, false)}
        <p class="error"></p>
        <div class="modal-footer" style="padding:14px 0 0"><button type="submit" class="btn btn-primary">💾 Сохранить</button></div>
      </form>

      <div data-panel="variants" ${tab === 'variants' ? '' : 'hidden'}>
        <div class="table-wrap"><table><thead><tr><th>Артикул</th><th>Название</th><th>Қаз.</th><th>Цвет</th><th>Цена, ₸</th>
          ${isOwner() ? '<th>Закуп, ₸</th>' : ''}<th>В продаже</th><th></th></tr></thead><tbody>
          ${[...p.variants, { id: 'new', sku: '', name: '', color_hex: null, retail_price: null, cost: null, active: true }].map((v) => `
            <tr data-vid="${v.id}">
              <td><input class="v-sku" value="${esc(v.sku)}" placeholder="Артикул" style="width:120px"></td>
              <td><input class="v-name" value="${esc(v.name)}" placeholder="${v.id === 'new' ? 'Новый цвет' : ''}" style="width:150px"></td>
              <td><input class="v-name-kk" value="${esc(v.name_kk)}" placeholder="для сайта" style="width:120px"></td>
              <td><label class="row-checks" style="margin:0"><input class="v-has-color" type="checkbox" ${v.color_hex ? 'checked' : ''}>
                <input class="v-color" type="color" value="${esc(v.color_hex ?? '#8a8a8a')}"></label></td>
              <td><input class="v-price" type="number" min="1" value="${esc(v.retail_price)}" placeholder="${fmt(p.retail_price)}" style="width:110px"
                ${v.id !== 'new' && !isOwner() ? 'disabled' : ''}></td>
              ${isOwner() ? `<td><input class="v-cost" type="number" min="0" value="${esc(v.cost)}" style="width:110px"></td>` : ''}
              <td><input class="v-active" type="checkbox" ${v.active ? 'checked' : ''}></td>
              <td><button class="btn btn-sm ${v.id === 'new' ? 'btn-primary' : ''}" data-save="${v.id}">${v.id === 'new' ? '➕ Добавить' : '💾'}</button></td>
            </tr>`).join('')}
        </tbody></table></div>
        <p class="muted">Пустая цена — берётся цена товара. ${isOwner() ? 'Закуп сохраняется с сегодняшней даты, старые продажи не пересчитываются.' : ''}</p>
      </div>

      <form id="pp" data-panel="prices" autocomplete="off" ${tab === 'prices' ? '' : 'hidden'}>
        <div class="table-wrap"><table><thead><tr><th>Город</th><th>РРЦ, ₸</th></tr></thead><tbody>
          ${dicts.cities.map((c) => {
            const cp = p.city_prices.find((x) => x.city_id === c.id) ?? {};
            return `<tr data-city="${c.id}"><td>${esc(c.name)}</td>
              <td><input class="cp-price" type="number" min="1" value="${esc(cp.price)}" placeholder="${fmt(p.retail_price)}" style="width:120px" ${priceLock}></td></tr>`;
          }).join('')}
        </tbody></table></div>
        <p class="muted">Пустая РРЦ — базовая цена товара (${money(p.retail_price)}). Варианты со своей ценой цену города не получают.
          Сайт показывает цены города, выбранного в «Сайт → Общие».${priceLock ? ' Меняет руководитель или сотрудник с правом «Товары».' : ''}</p>
        <p class="error"></p>
        ${priceLock ? '' : '<div class="modal-footer" style="padding:14px 0 0"><button type="submit" class="btn btn-primary">💾 Сохранить цены</button></div>'}
        <h4 style="margin:18px 0 8px">Акции с этим товаром</h4>
        ${p.promotions.length ? table([{ t: 'Акция', v: (x) => esc(x.name) }, { t: 'Сроки', v: (x) => `${dateRu(x.starts_on)} — ${dateRu(x.ends_on)}` },
          { t: 'Скидка', v: (x) => (x.sale_price ? money(x.sale_price) : `−${Number(x.discount_pct)}%`) }, { t: 'Статус', v: (x) => promoBadge(x.status) }], p.promotions)
          : '<p class="muted">Товар не участвует в акциях.</p>'}
        <p class="muted"><a href="#promotions">🏷 Все акции</a></p>
      </form>

      <div data-panel="photos" ${tab === 'photos' ? '' : 'hidden'}>
        <div class="filters">
          <input type="file" id="ph-file" accept="image/jpeg,image/png,image/webp" multiple>
          <select id="ph-variant">${opts(p.variants, 'Ко всему товару')}</select>
          <button class="btn btn-primary btn-sm" id="ph-upload">⬆ Загрузить</button>
          <span class="muted">JPG, PNG или WebP до 10 МБ — сохраняется в WebP, до 2000 px. Первое фото — главное.</span>
        </div>
        <div class="img-grid">${p.images.map((img, i) => `
          <div class="img-card"><img src="${esc(img.url)}" alt="">
            <div class="img-actions">
              <span>${i === 0 ? badgeOf('Главное', 'blue') : `<button class="link" data-main="${img.id}">★ Сделать главным</button>`}
                ${img.variant_id ? `<div class="muted">${esc(vName(img.variant_id))}</div>` : ''}</span>
              <button class="link" style="color:var(--red)" data-del="${img.id}">✕</button>
            </div></div>`).join('') || '<p class="empty">Фото пока нет</p>'}</div>
      </div>
    </div>`);

  $('#pf-cat', m).value = p.category_id;
  bindSlug(m, false);
  $$('[data-tab]', m).forEach((b) => b.addEventListener('click', () => {
    $$('[data-tab]', m).forEach((x) => x.classList.toggle('active', x === b));
    $$('[data-panel]', m).forEach((x) => { x.hidden = x.dataset.panel !== b.dataset.tab; });
  }));
  const again = (t, msg) => { toast(msg, 'success'); reloadProducts?.(); return openProduct(id, t); };

  $('#p-publish', m)?.addEventListener('click', async () => {
    try { await api('/products/' + id, { published: true }); await again(tab, 'Товар опубликован на сайте'); } catch (x) { showError(x); }
  });

  onSubmit($('#pf', m), async () => {
    await api('/products/' + id, readProduct($('#pf', m)));
    await again('main', 'Карточка сохранена');
  });

  onSubmit($('#pp', m), async () => {
    const num = (el) => (el.value.trim() ? Number(el.value) : null);
    const items = $$('[data-city]', $('#pp', m)).map((tr) => ({ city_id: Number(tr.dataset.city), price: num($('.cp-price', tr)) }));
    await api(`/products/${id}/prices`, { items });
    await again('prices', 'Цены сохранены');
  });

  $$('[data-save]', m).forEach((b) => b.addEventListener('click', async () => {
    const tr = b.closest('tr');
    const val = (c) => $(c, tr)?.value.trim();
    const v = { sku: val('.v-sku'), name: val('.v-name'), name_kk: val('.v-name-kk') || null, active: $('.v-active', tr).checked,
      color_hex: $('.v-has-color', tr).checked ? $('.v-color', tr).value : null };
    if (!$('.v-price', tr).disabled) v.retail_price = val('.v-price') ? Number(val('.v-price')) : null;
    if (isOwner() && val('.v-cost')) v.cost = Number(val('.v-cost'));
    if (!v.sku || !v.name) return toast('Укажите артикул и название варианта', 'error');
    b.disabled = true;
    try {
      if (b.dataset.save === 'new') await api(`/products/${id}/variants`, v); else await api('/variants/' + b.dataset.save, v);
      await again('variants', b.dataset.save === 'new' ? `Вариант «${v.name}» добавлен` : `Вариант «${v.name}» сохранён`);
    } catch (x) { b.disabled = false; showError(x); }
  }));

  $('#ph-upload', m).addEventListener('click', async (e) => {
    const files = [...$('#ph-file', m).files];
    if (!files.length) return toast('Выберите файлы', 'error');
    e.target.disabled = true;
    const variant = $('#ph-variant', m).value;
    let done = 0;
    try {
      for (const f of files) {
        const fd = new FormData();
        fd.append('file', f);
        await api(`/products/${id}/images${variant ? '?variant_id=' + variant : ''}`, fd);
        done++;
      }
    } catch (x) { showError(x); }
    if (done) await again('photos', `Загружено фото: ${done}`); else e.target.disabled = false;
  });
  $$('[data-main]', m).forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/images/${b.dataset.main}/main`, {}); await again('photos', 'Главное фото изменено'); } catch (x) { showError(x); }
  }));
  // Удаление в два нажатия, без системного окна подтверждения
  $$('[data-del]', m).forEach((b) => b.addEventListener('click', async () => {
    if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Удалить?'; return; }
    try { await api(`/images/${b.dataset.del}/delete`, {}); await again('photos', 'Фото удалено'); } catch (x) { showError(x); }
  }));
}

// ================= Склад: остатки, движения, операции =================
const S = { view: 'stock', search: '', city: '', onlyStock: false, mFrom: shiftDays(30), mTo: today(), mCity: '' };
const MOVES = {
  receipt: ['Поступление', 'green'], sale: ['Продажа', 'blue'], sale_cancel: ['Возврат (отмена заказа)', 'gray'],
  transfer_out: ['Перемещение: ушло', 'yellow'], transfer_in: ['Перемещение: пришло', 'yellow'],
  writeoff: ['Списание', 'red'], adjustment: ['Инвентаризация', 'gray'],
};

async function pageStock() {
  const [rows, transit] = await Promise.all([api('/stock'), api('/in-transit')]);
  // Заказано у поставщиков и ещё не пришло: по товару — сколько и куда
  const inTransit = new Map();
  for (const t of transit) {
    const x = inTransit.get(t.variant_id) ?? { qty: 0, where: [] };
    x.qty += t.qty;
    x.where.push(`${t.city}: ${t.qty}${t.expected_date ? ` (ждём ${dateRu(t.expected_date)})` : ''}`);
    inTransit.set(t.variant_id, x);
  }
  main.innerHTML = `
    <div class="header">
      ${can('purchases') ? '<a class="btn btn-primary btn-sm" href="#purchases" title="Приход товара оформляется в «Закупках»">📥 Приход</a>' : ''}
      ${can('stock') ? `<button class="btn btn-sm" data-op="writeoff">📤 Списание</button>
        <button class="btn btn-sm" data-op="transfer">🔁 Перемещение</button>
        <button class="btn btn-sm" data-op="count">📋 Инвентаризация</button>` : '<h1>📦 Склад</h1>'}
      <div class="header-right"><div class="tabs">
        <button class="tab ${S.view === 'stock' ? 'active' : ''}" data-view="stock">Остатки</button>
        <button class="tab ${S.view === 'moves' ? 'active' : ''}" data-view="moves">Движения</button></div></div>
    </div>
    <div id="s-body"></div>`;
  $$('[data-view]').forEach((b) => b.addEventListener('click', () => { S.view = b.dataset.view; pageStock().catch((x) => showError(x)); }));
  $$('[data-op]').forEach((b) => b.addEventListener('click', () => openStockOp(b.dataset.op, rows)));
  if (S.view === 'moves') return renderMoves();

  $('#s-body').innerHTML = `
    <div class="filters">
      <input id="s-search" placeholder="Поиск (название, артикул)..." style="width:260px" value="${esc(S.search)}">
      ${stockCities().length > 1 ? `<select id="s-city">${opts(stockCities().map((c) => c.name), 'Наличие: любой город')}</select>` : ''}
      <label style="display:flex;gap:6px;align-items:center;cursor:pointer"><input type="checkbox" id="s-only" ${S.onlyStock ? 'checked' : ''}> Только в наличии</label>
    </div>
    <div class="table-wrap" id="s-table"></div>`;
  if ($('#s-city')) $('#s-city').value = S.city;
  const render = () => {
    const words = S.search.toLowerCase().split(/\s+/).filter(Boolean);
    const qty = (r) => (S.city ? r.by_city[S.city] ?? 0 : r.total);
    const list = rows.filter((r) => words.every((w) => `${r.product} ${r.variant} ${r.sku}`.toLowerCase().includes(w)) && (!S.onlyStock || qty(r) > 0));
    const cell = (q) => (q > 0 ? `<span class="badge badge-green">${q}</span>` : `<span class="zero">${q ?? 0}</span>`);
    $('#s-table').innerHTML = table([
      { t: 'Товар', v: (r) => esc(r.product) + (r.product_active === false ? ` ${badgeOf('Снят с продажи', 'red')}` : '') },
      { t: 'Вариант', v: (r) => esc(r.variant) }, { t: 'Артикул', v: (r) => esc(r.sku) },
      { t: 'Категория', v: (r) => esc(r.category) },
      ...stockCities().map((c) => ({ t: esc(c.name), num: true, v: (r) => cell(r.by_city[c.name]), f: list.reduce((s, r) => s + (r.by_city[c.name] ?? 0), 0) })),
      { t: 'Всего', num: true, v: (r) => `<b>${r.total}</b>`, f: list.reduce((s, r) => s + r.total, 0) },
      ...(inTransit.size ? [{ t: '🚚 В пути', num: true, v: (r) => (inTransit.has(r.variant_id)
        ? `<span class="badge badge-yellow" title="${esc(inTransit.get(r.variant_id).where.join('; '))}">+${inTransit.get(r.variant_id).qty}</span>` : ''),
      f: list.reduce((s, r) => s + (inTransit.get(r.variant_id)?.qty ?? 0), 0) }] : []),
    ], list);
  };
  $('#s-search').addEventListener('input', (e) => { S.search = e.target.value; render(); });
  $('#s-city')?.addEventListener('change', (e) => { S.city = e.target.value; render(); });
  $('#s-only').addEventListener('change', (e) => { S.onlyStock = e.target.checked; render(); });
  render();
}

async function renderMoves() {
  $('#s-body').innerHTML = `
    <div class="filters">
      <div class="period-picker"><span>Период:</span>
        <input type="date" id="m-from" value="${S.mFrom}"><span>|</span><input type="date" id="m-to" value="${S.mTo}"></div>
      <select id="m-city">${opts(stockCities(), 'Город: Все')}</select>
      <span class="muted">Показываются последние 1000 движений за период</span>
    </div>
    <div class="table-wrap" id="m-table"><p class="empty">Загрузка…</p></div>`;
  $('#m-city').value = S.mCity;
  for (const [id, k] of [['#m-from', 'mFrom'], ['#m-to', 'mTo'], ['#m-city', 'mCity']]) {
    $(id).addEventListener('change', (e) => { S[k] = e.target.value; renderMoves().catch((x) => showError(x)); });
  }
  const rows = await api(`/movements?from=${S.mFrom}&to=${S.mTo}${S.mCity ? '&city_id=' + S.mCity : ''}`);
  if (!$('#m-table')) return;
  $('#m-table').innerHTML = table([
    { t: 'Когда', v: (r) => new Date(r.moved_at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) },
    { t: 'Город', v: (r) => esc(r.city) }, { t: 'Операция', v: (r) => (r.purchase_id && r.type === 'adjustment' ? badgeOf('Отмена прихода', 'red') : badgeOf(...MOVES[r.type])) },
    { t: 'Товар', v: (r) => `${esc(r.product)} — ${esc(r.variant)}` }, { t: 'Артикул', v: (r) => esc(r.sku) },
    { t: 'Кол-во', num: true, v: (r) => `<b style="color:${r.qty > 0 ? 'var(--green)' : 'var(--red)'}">${r.qty > 0 ? '+' : ''}${r.qty}</b>` },
    { t: 'Комментарий', v: (r) => esc(r.comment) }, { t: 'Кто', v: (r) => esc(r.user_name ?? 'система') },
  ], rows);
}

// Окна складских операций (руководитель). rows — остатки по вариантам из /api/stock.
// Во всех операциях можно сразу несколько товаров: строки таблицы проводятся одной операцией.
function openStockOp(op, rows) {
  const name = (r) => `${r.product} — ${r.variant} (${r.sku})${r.product_active === false ? ' · снят с продажи' : ''}`;
  const variantOpts = opts(rows.map((r) => ({ id: r.variant_id, name: name(r) })), '— выберите товар —');
  const cityOpts = opts(dicts.cities);
  const field = (label, html) => `<label class="field"><span>${label}</span>${html}</label>`;
  const qtyTitle = op === 'count' ? 'По факту, шт.' : 'Кол-во';
  const T = {
    writeoff: ['📤 Списание (брак, повреждение)', `<div class="form-grid">${field('Город (склад) *', `<select name="city_id">${cityOpts}</select>`)}
      ${field('Причина *', '<input name="reason" placeholder="Брак: скол на столешнице">')}</div>`, ''],
    transfer: ['🔁 Перемещение между городами', `<div class="form-grid">${field('Откуда *', `<select name="city_id">${cityOpts}</select>`)}
      ${field('Куда *', `<select name="to_city_id">${cityOpts}</select>`)}${field('Комментарий', '<input name="comment">')}</div>`,
      '<p class="muted">Закрываете филиал? Нажмите «Взять все остатки склада» — в таблицу попадут все товары, что числятся в городе «Откуда».</p>'],
    count: ['📋 Инвентаризация: фактический остаток', `<div class="form-grid">${field('Город (склад) *', `<select name="city_id">${cityOpts}</select>`)}
      ${field('Комментарий', '<input name="comment" placeholder="Инвентаризация">')}</div>`,
      '<p class="muted">Впишите, сколько насчитали. Разницу с учётом система запишет как корректировку; строки, где факт совпал с учётом, ничего не меняют.</p>'],
  }[op];
  const fill = { transfer: '📦 Взять все остатки склада', count: '📦 Все товары склада' }[op];
  const m = openModal(`${modalHead(T[0])}
    <form id="f" style="display:contents" autocomplete="off"><div class="modal-body">${T[1]}
      <div class="table-wrap"><table><thead><tr><th>Товар</th><th class="num">${qtyTitle}</th><th class="num">Сейчас на складе</th><th></th></tr></thead>
        <tbody id="r-items"></tbody></table></div>
      <p class="row-actions"><button type="button" class="btn btn-sm" id="r-add">➕ Ещё строка</button>
        ${fill ? `<button type="button" class="btn btn-sm" id="r-fill">${fill}</button>` : ''}</p>
      ${T[2]}<p class="error"></p></div>
    <div class="modal-footer"><span class="muted" id="r-sum"></span><button type="button" class="btn" data-close>Отмена</button><button type="submit" class="btn btn-primary">Провести</button></div></form>`,
  true);
  const form = $('#f', m);
  const cityName = () => dicts.cities.find((c) => String(c.id) === form.city_id.value)?.name;
  const have = (variantId) => rows.find((r) => String(r.variant_id) === String(variantId))?.by_city[cityName()] ?? 0;
  const lines = () => $$('#r-items tr', m);
  const refresh = () => {
    lines().forEach((tr) => { $('.r-have', tr).textContent = $('.r-v', tr).value ? have($('.r-v', tr).value) : '—'; });
    const n = lines().filter((tr) => $('.r-v', tr).value).length;
    $('#r-sum', m).textContent = n ? `Товаров в операции: ${n}` : '';
  };
  const addRow = (variantId = '', qty = op === 'count' ? '' : 1) => {
    const tr = $('#r-items', m).insertRow();
    tr.innerHTML = `<td><select class="r-v" style="min-width:280px">${variantOpts}</select></td>
      <td class="num"><input class="r-q" type="number" min="${op === 'count' ? 0 : 1}" value="${qty}" style="width:90px"></td>
      <td class="num r-have">—</td><td><button type="button" class="link r-rm" title="Убрать строку">✕</button></td>`;
    $('.r-v', tr).value = variantId;
    $('.r-rm', tr).addEventListener('click', () => { tr.remove(); refresh(); });
  };
  // Заполнить таблицу товарами склада: для перемещения — всё, что есть, целиком; для инвентаризации — все товары с текущим учётом
  $('#r-fill', m)?.addEventListener('click', () => {
    const here = (r) => r.by_city[cityName()] ?? 0;
    const list = rows.filter((r) => (op === 'transfer' ? here(r) > 0 : r.product_active !== false || here(r) !== 0));
    if (!list.length) return toast(`В городе ${cityName()} нет товара`, 'error');
    $('#r-items', m).innerHTML = '';
    list.forEach((r) => addRow(r.variant_id, op === 'transfer' ? here(r) : Math.max(0, here(r))));
    refresh();
  });
  $('#r-items', m).addEventListener('change', refresh);
  form.city_id.addEventListener('change', refresh);
  $('#r-add', m).addEventListener('click', () => { addRow(); refresh(); });
  addRow();

  onSubmit(form, async (d) => {
    const city_id = Number(d.city_id);
    const items = lines().map((tr) => ({ variant_id: Number($('.r-v', tr).value), q: $('.r-q', tr).value }))
      .filter((i) => i.variant_id);
    if (!items.length) throw new Error('Выберите хотя бы один товар');
    if (new Set(items.map((i) => i.variant_id)).size !== items.length) throw new Error('Один и тот же товар выбран в двух строках — объедините их');
    if (op === 'count') {
      if (items.some((i) => i.q === '' || !(Number(i.q) >= 0))) throw new Error('Укажите фактический остаток в каждой строке');
      const r = await api('/stock/count', { city_id, items: items.map((i) => ({ variant_id: i.variant_id, actual: Number(i.q) })), comment: d.comment });
      toast(r.changed ? `Исправлено строк: ${r.changed}, итог ${r.diff > 0 ? '+' : ''}${r.diff} шт.` : 'Остатки совпали с учётом', 'success');
    } else {
      if (items.some((i) => !(Number(i.q) >= 1))) throw new Error('Количество должно быть больше нуля');
      const list = items.map((i) => ({ variant_id: i.variant_id, qty: Number(i.q) }));
      const total = list.reduce((s, i) => s + i.qty, 0);
      if (op === 'writeoff') {
        await api('/stock/writeoff', { city_id, items: list, reason: d.reason });
        toast(`Списано ${total} шт.`, 'success');
      } else {
        if (d.to_city_id === d.city_id) throw new Error('Города «Откуда» и «Куда» совпадают');
        await api('/stock/transfer', { from_city_id: city_id, to_city_id: Number(d.to_city_id), items: list, comment: d.comment });
        toast(`Перемещено ${total} шт.`, 'success');
      }
    }
    closeModal();
    await pageStock();
  });
}

// ================= Закупки: приходы, поставщики, оплаты (право «Закупки») =================
// Приход — накладная поставщика: товар, цена закупа, количество по городам. Проведение кладёт товар на склады
// и обновляет цену закупа с даты накладной. Отмена проведённого — обратными движениями, если товар ещё на складе.
const PURCHASE_STATUS = {
  draft: ['Черновик', 'gray'], ordered: ['В пути', 'yellow'], received: ['Проведён', 'green'], cancelled: ['Отменён', 'red'],
};
const PU = { tab: 'purchases', status: '', supplier: '', from: shiftDays(90), to: today() };
const dateRu = (d) => (d ? new Date(d + 'T00:00').toLocaleDateString('ru-RU') : '—');

async function pagePurchases() {
  const suppliers = await api('/suppliers');
  const supOpts = (empty) => opts(suppliers.filter((s) => s.active).map((s) => ({ id: s.id, name: s.name })), empty);
  const tabs = [['purchases', '📄 Приходы'], ['suppliers', '🏭 Поставщики'], ['payments', '💳 Оплаты']];
  main.innerHTML = `
    <div class="header"><h1>🚚 Закупки</h1>
      <div class="header-right">
        ${PU.tab === 'purchases' ? '<button class="btn btn-primary btn-sm" id="pu-new">➕ Новый приход</button>' : ''}
        ${PU.tab === 'suppliers' ? '<button class="btn btn-primary btn-sm" id="su-new">➕ Поставщик</button>' : ''}
        ${PU.tab === 'payments' ? '<button class="btn btn-primary btn-sm" id="pay-new">➕ Оплата</button>' : ''}
        <div class="tabs">${tabs.map(([k, t]) => `<button class="tab ${k === PU.tab ? 'active' : ''}" data-putab="${k}">${t}</button>`).join('')}</div></div></div>
    <div id="pu-body"><p class="empty">Загрузка…</p></div>`;
  $$('[data-putab]').forEach((b) => b.addEventListener('click', () => { PU.tab = b.dataset.putab; pagePurchases().catch((x) => showError(x)); }));
  $('#pu-new')?.addEventListener('click', () => {
    if (!suppliers.some((s) => s.active)) return toast('Сначала добавьте поставщика на вкладке «Поставщики»', 'error');
    openPurchase(null).catch((x) => showError(x));
  });
  $('#su-new')?.addEventListener('click', () => openSupplier(null));
  $('#pay-new')?.addEventListener('click', () => openPayment({ suppliers }));

  if (PU.tab === 'suppliers') {
    $('#pu-body').innerHTML = `<div class="table-wrap">${table([
      { t: 'Поставщик', v: (s) => `<b>${esc(s.name)}</b>${s.comment ? `<div class="muted">${esc(s.comment)}</div>` : ''}` },
      { t: 'Контакт', v: (s) => [esc(s.contact ?? ''), esc(s.phone ?? '')].filter(Boolean).join('<br>') || '—' },
      { t: 'Закуплено', num: true, v: (s) => money(s.bought), f: money(suppliers.reduce((a, s) => a + Number(s.bought), 0)) },
      { t: 'Оплачено', num: true, v: (s) => money(s.paid), f: money(suppliers.reduce((a, s) => a + Number(s.paid), 0)) },
      { t: 'Долг', num: true, v: (s) => (Number(s.debt) > 0 ? `<b style="color:var(--red)">${money(s.debt)}</b>` : Number(s.debt) < 0 ? `<span title="Переплата">${money(s.debt)}</span>` : '0 ₸'),
        f: money(suppliers.reduce((a, s) => a + Number(s.debt), 0)) },
      { t: 'Последний приход', v: (s) => dateRu(s.last_date) },
      { t: '', v: (s) => `${s.active ? '' : badgeOf('Не работаем', 'gray')}
          <button class="btn btn-sm" data-su="${s.id}">✏️</button>
          <button class="btn btn-sm" data-supay="${s.id}">💳 Оплата</button>
          <button class="btn btn-sm" data-sulist="${s.id}">📄 Приходы</button>` },
    ], suppliers)}</div>
    <p class="muted">Закуплено — сумма проведённых приходов. Долг = закуплено − оплачено; минус — переплата (аванс).</p>`;
    $$('[data-su]').forEach((b) => b.addEventListener('click', () => openSupplier(suppliers.find((s) => s.id === Number(b.dataset.su)))));
    $$('[data-supay]').forEach((b) => b.addEventListener('click', () => openPayment({ suppliers, supplierId: Number(b.dataset.supay) })));
    $$('[data-sulist]').forEach((b) => b.addEventListener('click', () => {
      Object.assign(PU, { tab: 'purchases', supplier: b.dataset.sulist, status: '', from: '' });
      pagePurchases().catch((x) => showError(x));
    }));
    return;
  }

  if (PU.tab === 'payments') {
    const pays = await api('/supplier-payments');
    $('#pu-body').innerHTML = `<div class="table-wrap">${table([
      { t: 'Дата', v: (p) => dateRu(p.paid_on) }, { t: 'Поставщик', v: (p) => esc(p.supplier) },
      { t: 'Сумма', num: true, v: (p) => `<b>${money(p.amount)}</b>`, f: money(pays.reduce((a, p) => a + Number(p.amount), 0)) },
      { t: 'За приход', v: (p) => (p.purchase_id ? `<a href="#" data-open-pu="${p.purchase_id}">№${p.purchase_id}${p.doc_number ? ` (накл. ${esc(p.doc_number)})` : ''}</a>` : '—') },
      { t: 'Комментарий', v: (p) => esc(p.comment ?? '') }, { t: 'Внёс', v: (p) => esc(p.created_by_name ?? '') },
      { t: '', v: (p) => `<button class="btn btn-sm" data-paydel="${p.id}" title="Удалить ошибочную оплату">🗑</button>` },
    ], pays)}</div>
    <p class="muted">Ошибочную оплату можно удалить — это останется в журнале действий.</p>`;
    $$('[data-open-pu]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); openPurchase(Number(a.dataset.openPu)).catch((x) => showError(x)); }));
    $$('[data-paydel]').forEach((b) => b.addEventListener('click', async () => {
      if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Удалить?'; return; }
      try { await api(`/supplier-payments/${b.dataset.paydel}/delete`, {}); toast('Оплата удалена', 'success'); await pagePurchases(); } catch (x) { showError(x); }
    }));
    return;
  }

  // Приходы
  const qs = new URLSearchParams(Object.entries({ status: PU.status, supplier_id: PU.supplier, from: PU.from, to: PU.to }).filter(([, v]) => v));
  const rows = await api('/purchases?' + qs);
  $('#pu-body').innerHTML = `
    <div class="filters">
      <select id="pu-status"><option value="">Статус: все</option>${Object.entries(PURCHASE_STATUS).map(([k, [t]]) => `<option value="${k}">${t}</option>`).join('')}</select>
      <select id="pu-sup">${opts(suppliers.map((s) => ({ id: s.id, name: s.name })), 'Поставщик: все')}</select>
      <div class="period-picker"><span>Дата накладной:</span><input type="date" id="pu-from" value="${PU.from}"><span>|</span><input type="date" id="pu-to" value="${PU.to}"></div>
      <span class="muted">Черновики и «в пути» — всегда сверху</span>
    </div>
    <div class="table-wrap">${table([
      { t: '№', v: (r) => `<b>${r.id}</b>` }, { t: 'Накладная', v: (r) => `${dateRu(r.doc_date)}${r.doc_number ? `<div class="muted">№ ${esc(r.doc_number)}</div>` : ''}` },
      { t: 'Поставщик', v: (r) => esc(r.supplier) },
      { t: 'Статус', v: (r) => badgeOf(...PURCHASE_STATUS[r.status]) + (r.status === 'ordered' && r.expected_date ? `<div class="muted">ждём ${dateRu(r.expected_date)}</div>` : '') },
      { t: 'Города', v: (r) => esc(r.cities ?? '—') },
      { t: 'Товаров', num: true, v: (r) => `${r.lines} · ${r.qty} шт` },
      { t: 'Сумма', num: true, v: (r) => `<b>${money(r.total)}</b>${Number(r.paid) ? `<div class="muted">оплачено ${money(r.paid)}</div>` : ''}`,
        f: money(rows.filter((r) => r.status === 'received').reduce((a, r) => a + Number(r.total), 0)) },
      { t: 'Оформил', v: (r) => esc(r.created_by_name ?? '') },
    ], rows, (r) => `data-pu="${r.id}" style="cursor:pointer" ${r.status === 'ordered' ? 'class="row-new"' : ''}`)}</div>
    <p class="muted">Итог внизу — сумма проведённых приходов в списке. Нажмите на приход, чтобы открыть.</p>`;
  $('#pu-status').value = PU.status;
  $('#pu-sup').value = PU.supplier;
  for (const [sel, k] of [['#pu-status', 'status'], ['#pu-sup', 'supplier'], ['#pu-from', 'from'], ['#pu-to', 'to']]) {
    $(sel).addEventListener('change', (e) => { PU[k] = e.target.value; pagePurchases().catch((x) => showError(x)); });
  }
  $$('[data-pu]').forEach((tr) => tr.addEventListener('click', () => openPurchase(Number(tr.dataset.pu)).catch((x) => showError(x))));
}

// Окно прихода: черновик и «в пути» редактируются; проведённый и отменённый — только просмотр
async function openPurchase(id) {
  const [stock, suppliers, lastCosts, pu] = await Promise.all([
    api('/stock'), api('/suppliers'), api('/purchases/last-costs'), id ? api('/purchases/' + id) : null]);
  const editable = !pu || ['draft', 'ordered'].includes(pu.status);
  const cities = dicts.cities;
  const variants = stock.filter((r) => r.product_active !== false);
  const vName = (r) => `${r.product} — ${r.variant} (${r.sku})`;
  const costOf = Object.fromEntries(lastCosts.map((c) => [c.variant_id, c.cost]));
  const title = pu ? `Приход №${pu.id} ${badgeOf(...PURCHASE_STATUS[pu.status])}` : 'Новый приход';
  const reload = async () => { closeModal(); await pagePurchases(); };

  if (!editable) {
    // Просмотр: строки по товарам, количества по городам
    const byVar = new Map();
    for (const it of pu.items) {
      const row = byVar.get(it.variant_id) ?? { ...it, cities: {} };
      row.cities[it.city] = it.qty;
      byVar.set(it.variant_id, row);
    }
    const cityNames = [...new Set(pu.items.map((i) => i.city))];
    const lines = [...byVar.values()];
    const m = openModal(`${modalHead(title)}
      <div class="modal-body">
        <div class="pu-info">
          <div><span class="muted">Поставщик</span><b>${esc(pu.supplier)}</b></div>
          <div><span class="muted">Накладная</span><b>${pu.doc_number ? '№ ' + esc(pu.doc_number) + ' от ' : ''}${dateRu(pu.doc_date)}</b></div>
          <div><span class="muted">Оформил</span><b>${esc(pu.created_by_name ?? '—')}</b></div>
          ${pu.received_at ? `<div><span class="muted">Провёл</span><b>${esc(pu.received_by_name ?? '')}, ${new Date(pu.received_at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</b></div>` : ''}
          ${pu.status === 'cancelled' ? `<div><span class="muted">Отменён</span><b>${new Date(pu.cancelled_at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}: ${esc(pu.cancel_reason)}</b></div>` : ''}
          ${pu.comment ? `<div style="grid-column:1/-1"><span class="muted">Комментарий</span>${esc(pu.comment)}</div>` : ''}
        </div>
        <div class="table-wrap">${table([
          { t: 'Товар', v: (r) => `${esc(r.product)} — ${esc(r.variant)}<div class="muted">${esc(r.sku)}</div>` },
          { t: 'Закуп', num: true, v: (r) => money(r.cost) + (r.prev_cost != null && Number(r.prev_cost) !== Number(r.cost) ? `<div class="muted">было ${money(r.prev_cost)}</div>` : '') },
          ...cityNames.map((c) => ({ t: esc(c), num: true, v: (r) => r.cities[c] ?? '—' })),
          { t: 'Всего', num: true, v: (r) => Object.values(r.cities).reduce((a, q) => a + q, 0), f: pu.qty },
          { t: 'Сумма', num: true, v: (r) => money(Object.values(r.cities).reduce((a, q) => a + q, 0) * r.cost), f: `<b>${money(pu.total)}</b>` },
        ], lines)}</div>
        <p><b>Оплачено:</b> ${money(pu.paid)}${pu.payments.length ? ` (${pu.payments.map((p) => `${dateRu(p.paid_on)} — ${money(p.amount)}`).join('; ')})` : ''}</p>
        ${pu.status === 'received' ? `<form id="pu-cancel" class="pu-cancel" autocomplete="off">
          <label class="field" style="flex:1"><span>Отменить приход — причина *</span><input name="reason" required placeholder="Ошибка в накладной, возврат поставщику…"></label>
          <button type="submit" class="btn">↩ Отменить приход</button>
          <p class="muted" style="flex-basis:100%">Товар уйдёт со складов обратными движениями (если его ещё не продали), цена закупа вернётся к прежней.</p>
          <p class="error"></p></form>` : ''}
      </div>
      <div class="modal-footer">
        ${pu.status === 'received' ? `<button type="button" class="btn" id="pu-pay">💳 Оплата по приходу</button>` : ''}
        <button type="button" class="btn btn-primary" data-close>Закрыть</button></div>`);
    if ($('#pu-cancel', m)) {
      onSubmit($('#pu-cancel', m), async (d) => {
        await api(`/purchases/${pu.id}/cancel`, { reason: d.reason });
        toast(`Приход №${pu.id} отменён`, 'success');
        await reload();
      });
    }
    $('#pu-pay', m)?.addEventListener('click', () => openPayment({ suppliers, supplierId: pu.supplier_id, purchaseId: pu.id, amount: Math.max(0, pu.total - pu.paid) }));
    return;
  }

  // Редактор: строка = товар + цена закупа + количество по каждому городу
  const m = openModal(`${modalHead(title)}
    <form id="f" style="display:contents" autocomplete="off"><div class="modal-body">
      <div class="form-grid">
        <label class="field"><span>Поставщик *</span><select name="supplier_id">${opts(suppliers.filter((s) => s.active || s.id === pu?.supplier_id), '— выберите —')}</select></label>
        <label class="field"><span>№ накладной</span><input name="doc_number" value="${esc(pu?.doc_number ?? '')}" placeholder="как у поставщика"></label>
        <label class="field"><span>Дата накладной *</span><input name="doc_date" type="date" value="${pu?.doc_date ?? today()}" required></label>
        <label class="field"><span>Ждём (если в пути)</span><input name="expected_date" type="date" value="${pu?.expected_date ?? ''}"></label>
        <label class="field" style="grid-column:1/-1"><span>Комментарий</span><input name="comment" value="${esc(pu?.comment ?? '')}" placeholder="Условия, доставка, кто принимал…"></label>
      </div>
      <div class="table-wrap"><table class="pu-lines"><thead><tr><th>Товар</th><th class="num">Закуп, ₸</th>
        ${cities.map((c) => `<th class="num">${esc(c.name)}, шт</th>`).join('')}<th class="num">Всего</th><th class="num">Сумма</th><th></th></tr></thead>
        <tbody id="pu-items"></tbody>
        <tfoot><tr><td colspan="${cities.length + 2}"><button type="button" class="btn btn-sm" id="pu-add">➕ Товар</button>
          ${can('products') ? '<button type="button" class="btn btn-sm" id="pu-newp">🆕 Новый товар, которого нет в списке</button>' : ''}</td>
          <td class="num"><b id="pu-qty">0</b></td><td class="num"><b id="pu-sum">0 ₸</b></td><td></td></tr></tfoot></table></div>
      <p class="muted">Количество пишите в колонку того города, куда товар поедет — отдельное перемещение не нужно. Цена закупа подставляется последняя известная;
        при проведении она станет ценой закупа товара с даты накладной.${can('products') ? ' Нет товара в списке? Нажмите «🆕 Новый товар».' : ' Нет товара в списке? Его заводит сотрудник с правом «Товары».'}</p>
      <div id="pu-np" class="site-card" hidden>
        <h3>🆕 Новый товар</h3>
        <div class="form-grid">
          <label class="field"><span>Название *</span><input class="np-name" placeholder="Стол обеденный Oslo"></label>
          <label class="field"><span>Категория *</span><select class="np-cat">${opts(dicts.categories)}</select></label>
          <label class="field"><span>Цена (РРЦ), ₸ *</span><input class="np-price" type="number" min="1"></label>
          <label class="field"><span>Артикул *</span><input class="np-sku" placeholder="OSLO-WHT"></label>
        </div>
        <p class="muted">Товар появится в приходе и будет скрыт с сайта. Фото, описание, другие цвета и публикация — потом в «🛋 Товары».</p>
        <p class="error np-error"></p>
        <button type="button" class="btn btn-primary btn-sm" id="np-save">💾 Создать и добавить в приход</button>
        <button type="button" class="btn btn-sm" id="np-cancel">Отмена</button>
      </div>
      <p class="error"></p></div>
    <div class="modal-footer">
      <button type="button" class="btn" data-close>Закрыть</button>
      ${pu ? '<button type="button" class="btn" id="pu-drop">✕ Отменить приход</button>' : ''}
      <button type="submit" class="btn" value="draft">💾 Черновик</button>
      <button type="submit" class="btn" value="ordered">🚚 Заказан, в пути</button>
      <button type="submit" class="btn btn-primary" value="receive">✅ Провести — товар пришёл</button>
    </div></form>`, false, true);
  const form = $('#f', m);
  if (pu) form.supplier_id.value = pu.supplier_id;
  const body = $('#pu-items', m);
  const recalc = () => {
    let qty = 0; let sum = 0;
    $$('tr', body).forEach((tr) => {
      const n = $$('.pu-q', tr).reduce((a, i) => a + (Number(i.value) || 0), 0);
      const s = n * (Number($('.pu-c', tr).value) || 0);
      $('.pu-n', tr).textContent = n;
      $('.pu-s', tr).textContent = money(s);
      qty += n; sum += s;
    });
    $('#pu-qty', m).textContent = qty;
    $('#pu-sum', m).textContent = money(sum);
  };
  const addLine = (variantId = '', cost = '', qtys = {}) => {
    const tr = body.insertRow();
    tr.innerHTML = `<td><select class="pu-v" style="min-width:260px">${opts(variants.map((r) => ({ id: r.variant_id, name: vName(r) })), '— выберите товар —')}</select></td>
      <td class="num"><input class="pu-c" type="number" min="0" step="1" value="${esc(cost)}" style="width:110px"></td>
      ${cities.map((c) => `<td class="num"><input class="pu-q" data-city="${c.id}" type="number" min="0" step="1" value="${qtys[c.id] ?? ''}" style="width:80px"></td>`).join('')}
      <td class="num pu-n">0</td><td class="num pu-s">0 ₸</td><td><button type="button" class="link r-rm" title="Убрать строку">✕</button></td>`;
    $('.pu-v', tr).value = variantId;
    $('.pu-v', tr).addEventListener('change', (e) => { if (!$('.pu-c', tr).value && costOf[e.target.value] != null) $('.pu-c', tr).value = costOf[e.target.value]; recalc(); });
    $('.r-rm', tr).addEventListener('click', () => { tr.remove(); recalc(); });
  };
  if (pu) {
    const byVar = new Map();
    for (const it of pu.items) {
      const row = byVar.get(it.variant_id) ?? { cost: it.cost, q: {} };
      row.q[it.city_id] = it.qty;
      byVar.set(it.variant_id, row);
    }
    byVar.forEach((r, v) => addLine(v, r.cost, r.q));
  }
  if (!body.rows.length) addLine();
  recalc();
  body.addEventListener('input', recalc);
  $('#pu-add', m).addEventListener('click', () => addLine());
  // Новый товар прямо из прихода: короткая карточка (скрыта с сайта) + первый вариант «Стандарт», сразу строкой в приход
  const np = $('#pu-np', m);
  $('#pu-newp', m)?.addEventListener('click', () => { np.hidden = false; $('.np-name', np).focus(); });
  $('#np-cancel', m)?.addEventListener('click', () => { np.hidden = true; });
  $('#np-save', m)?.addEventListener('click', async () => {
    const err = $('.np-error', np);
    err.textContent = '';
    const name = $('.np-name', np).value.trim(), sku = $('.np-sku', np).value.trim(), price = Number($('.np-price', np).value);
    try {
      if (!name || !sku || !(price > 0)) throw new Error('Заполните название, цену и артикул');
      $('#np-save', m).disabled = true;
      const { id: newId } = await api('/products', { name, slug: slugify(name), category_id: Number($('.np-cat', np).value), retail_price: price,
        variants: [{ sku, name: 'Стандарт' }] });
      const v = (await api('/products/' + newId)).variants[0];
      variants.push({ variant_id: v.id, product: name, variant: v.name, sku: v.sku });
      [...body.rows].find((tr) => !$('.pu-v', tr).value && !$$('.pu-q', tr).some((i) => i.value))?.remove();
      addLine(v.id);
      recalc();
      $$('input', np).forEach((i) => { i.value = ''; });
      np.hidden = true;
      toast(`Товар «${name}» создан и добавлен в приход. Фото и публикация — в «🛋 Товары»`, 'success');
    } catch (x) { showError(x, err); } finally { $('#np-save', m).disabled = false; }
  });
  // Enter в полях нового товара создаёт товар, а не отправляет весь приход
  np.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#np-save', m)?.click(); } });
  $('#pu-drop', m)?.addEventListener('click', async () => {
    const reason = prompt('Причина отмены прихода:');
    if (!reason?.trim()) return;
    try { await api(`/purchases/${pu.id}/cancel`, { reason }); toast(`Приход №${pu.id} отменён`, 'success'); await reload(); } catch (x) { showError(x); }
  });
  onSubmit(form, async (d, btn) => {
    const action = btn?.value ?? 'draft';
    const items = [];
    for (const tr of $$('tr', body)) {
      const variant_id = Number($('.pu-v', tr).value);
      const qs = $$('.pu-q', tr).filter((i) => Number(i.value) > 0);
      if (!variant_id && !qs.length) continue;
      if (!variant_id) throw new Error('В строке не выбран товар');
      if (!qs.length) throw new Error('Укажите количество хотя бы в одном городе');
      if ($('.pu-c', tr).value === '') throw new Error('Укажите цену закупа в каждой строке (0 — если бесплатно)');
      for (const i of qs) items.push({ variant_id, city_id: Number(i.dataset.city), qty: Number(i.value), cost: Number($('.pu-c', tr).value) });
    }
    const vs = items.map((i) => i.variant_id);
    if ($$('tr', body).filter((tr) => $('.pu-v', tr).value).length !== new Set(vs).size) throw new Error('Один товар в двух строках — объедините их');
    const payload = { supplier_id: Number(d.supplier_id) || 0, doc_number: d.doc_number || null, doc_date: d.doc_date || null,
      expected_date: d.expected_date || null, comment: d.comment || null, status: action === 'ordered' ? 'ordered' : (pu?.status === 'ordered' && action === 'receive' ? 'ordered' : 'draft'), items };
    let pid = pu?.id;
    if (pid) await api(`/purchases/${pid}`, payload);
    else pid = (await api('/purchases', payload)).id;
    if (action === 'receive') {
      try {
        await api(`/purchases/${pid}/receive`, {});
      } catch (x) { x.message = `Приход №${pid} сохранён, но не проведён: ${x.message}`; throw x; }
      toast(`Приход №${pid} проведён: товар на складах, цены закупа обновлены`, 'success');
    } else toast(action === 'ordered' ? `Приход №${pid}: заказан, в пути` : `Приход №${pid} сохранён как черновик`, 'success');
    await reload();
  });
}

function openSupplier(s) {
  const m = openModal(`${modalHead(s ? `Поставщик: ${esc(s.name)}` : 'Новый поставщик')}
    <form id="f" style="display:contents" autocomplete="off"><div class="modal-body"><div class="form-grid">
      <label class="field"><span>Название *</span><input name="name" required value="${esc(s?.name ?? '')}"></label>
      <label class="field"><span>Телефон</span><input name="phone" value="${esc(s?.phone ?? '')}"></label>
      <label class="field"><span>Контактное лицо</span><input name="contact" value="${esc(s?.contact ?? '')}"></label>
      ${s ? `<label class="field-check"><input type="checkbox" name="active" ${s.active ? 'checked' : ''}> Работаем (снимите, чтобы не предлагать в новых приходах)</label>` : ''}
      <label class="field" style="grid-column:1/-1"><span>Комментарий</span><textarea name="comment" rows="2" placeholder="Реквизиты, условия оплаты, сроки поставки">${esc(s?.comment ?? '')}</textarea></label>
    </div><p class="error"></p></div>
    <div class="modal-footer"><button type="button" class="btn" data-close>Отмена</button><button type="submit" class="btn btn-primary">Сохранить</button></div></form>`, true);
  onSubmit($('#f', m), async (d) => {
    const body = { name: d.name, phone: d.phone || null, contact: d.contact || null, comment: d.comment || null };
    if (s) await api(`/suppliers/${s.id}`, { ...body, active: !!d.active });
    else await api('/suppliers', body);
    closeModal();
    toast('Поставщик сохранён', 'success');
    await pagePurchases();
  });
}

async function openPayment({ suppliers, supplierId = '', purchaseId = '', amount = '' }) {
  const m = openModal(`${modalHead('💳 Оплата поставщику')}
    <form id="pay" style="display:contents" autocomplete="off"><div class="modal-body"><div class="form-grid">
      <label class="field"><span>Поставщик *</span><select name="supplier_id">${opts(suppliers.map((s) => ({ id: s.id, name: `${s.name}${Number(s.debt) ? ` — долг ${money(s.debt)}` : ''}` })), '— выберите —')}</select></label>
      <label class="field"><span>Сумма, ₸ *</span><input name="amount" type="number" min="1" step="1" required value="${amount || ''}"></label>
      <label class="field"><span>Дата оплаты</span><input name="paid_on" type="date" value="${today()}"></label>
      <label class="field"><span>За приход (необязательно)</span><select name="purchase_id"></select></label>
      <label class="field" style="grid-column:1/-1"><span>Комментарий</span><input name="comment" placeholder="Наличные, Kaspi, перевод…"></label>
    </div><p class="error"></p></div>
    <div class="modal-footer"><button type="button" class="btn" data-close>Отмена</button><button type="submit" class="btn btn-primary">Записать оплату</button></div></form>`, true);
  const f = $('#pay', m);
  const loadPurchases = async () => {
    const sid = f.supplier_id.value;
    const list = sid ? await api(`/purchases?status=received&supplier_id=${sid}`) : [];
    f.purchase_id.innerHTML = opts(list.map((p) => ({ id: p.id, name: `№${p.id} от ${dateRu(p.doc_date)} — ${money(p.total)}${Number(p.paid) ? `, оплачено ${money(p.paid)}` : ''}` })), '— без привязки —');
    f.purchase_id.value = String(purchaseId || '');
  };
  f.supplier_id.value = String(supplierId || '');
  f.supplier_id.addEventListener('change', () => { purchaseId = ''; loadPurchases().catch((x) => showError(x)); });
  await loadPurchases();
  onSubmit(f, async (d) => {
    await api('/supplier-payments', { supplier_id: Number(d.supplier_id) || 0, amount: Number(d.amount), paid_on: d.paid_on || null,
      purchase_id: d.purchase_id ? Number(d.purchase_id) : null, comment: d.comment || null });
    closeModal();
    toast(`Оплата ${money(d.amount)} записана`, 'success');
    await pagePurchases();
  });
}

// ================= Журнал действий (только руководитель) =================
const AUDIT_TABLES = {
  session: 'Вход в систему', user_logins: 'Логины и пароли', users: 'Сотрудники', orders: 'Заказы', order_items: 'Позиции заказов',
  clients: 'Клиенты', leads: 'Заявки', products: 'Товары', product_variants: 'Цвета товаров', product_images: 'Фото товаров',
  product_costs: 'Цены закупа', categories: 'Категории', stock_movements: 'Склад', purchases: 'Приходы', suppliers: 'Поставщики',
  supplier_payments: 'Оплаты поставщикам', security_settings: 'Безопасность', cities: 'Филиалы', pages: 'Страницы сайта', faq: 'Вопросы и ответы', slides: 'Слайдер',
  reviews: 'Отзывы', sources: 'Источники', payment_methods: 'Способы оплаты', delivery_methods: 'Способы доставки', settings: 'Настройки',
};
const AUDIT_ACTIONS = {
  INSERT: ['Добавил', 'green'], UPDATE: ['Изменил', 'blue'], DELETE: ['Удалил', 'red'], LOGIN: ['Вошёл', 'gray'], LOGOUT: ['Вышел', 'gray'],
  LOGIN_FAILED: ['Неудачный вход', 'red'], PASSWORD_CHANGED: ['Сменил свой пароль', 'yellow'], PASSWORD_RESET: ['Сбросил пароль', 'yellow'],
  LOGIN_CREATED: ['Выдал вход', 'yellow'], LOGIN_CHANGED: ['Сменил логин', 'yellow'],
};
const AUDIT_FIELDS = {
  name: 'название', title: 'заголовок', full_name: 'имя', status: 'статус', active: 'активен', published: 'на сайте', retail_price: 'цена',
  perms: 'права', orders_scope: 'видит заказы', stock_cities: 'видит склады', phone: 'телефон', address: 'адрес', cost: 'закуп',
  comment: 'комментарий', sale_price: 'цена продажи', qty: 'кол-во', role: 'роль', city_id: 'город', manager_id: 'менеджер',
  cancel_reason: 'причина отмены', body: 'текст', question: 'вопрос', answer: 'ответ', amount: 'сумма', doc_number: '№ накладной',
  doc_date: 'дата накладной', expected_date: 'ждём', must_change_password: 'сменить пароль', slug: 'адрес', on_site: 'на сайте', value: 'значение',
};
const AUDIT_SKIP = new Set(['updated_at', 'created_at', 'moderated_at', 'received_at', 'cancelled_at', 'approved_at']);
const A = { from: shiftDays(7), to: today(), user: '', table: '' };
const short = (v) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s == null ? '—' : s.length > 60 ? s.slice(0, 57) + '…' : s; };

function auditObject(r) {
  const d = r.new_data ?? r.old_data ?? {};
  if (r.table_name === 'session') return d.login ? `логин «${esc(d.login)}»` : '';
  if (r.table_name === 'orders' || r.table_name === 'order_items') return `Заказ №${esc(d.order_id ?? d.id ?? r.row_id)}`;
  if (r.table_name === 'purchases') return `Приход №${esc(r.row_id)}`;
  if (r.table_name === 'stock_movements') return `${MOVES[d.type]?.[0] ?? esc(d.type)} ${d.qty > 0 ? '+' : ''}${d.qty} шт · ${esc(dicts.cities.find((c) => c.id === d.city_id)?.name ?? '')}`;
  if (r.table_name === 'product_costs') return `вариант #${esc(d.variant_id)}: ${money(d.cost)} с ${dateRu(d.valid_from)}`;
  if (r.table_name === 'supplier_payments') return `${money(d.amount)} от ${dateRu(d.paid_on)}`;
  if (r.table_name === 'user_logins') return `сотрудник #${esc(r.row_id)}${d.login ? ` · ${esc(d.login)}` : ''}`;
  const name = d.name ?? d.title ?? d.full_name ?? d.question ?? d.first_name ?? d.key;
  return name ? esc(short(name)) : `#${esc(r.row_id ?? '')}`;
}
function auditChanges(r) {
  if (r.table_name === 'session') return r.new_data?.ip ? `<span class="muted">${esc(r.new_data.ip)} · ${esc(short(r.new_data.ua ?? ''))}</span>` : '';
  if (r.action === 'LOGIN_CHANGED') return `${esc(r.old_data.login)} → ${esc(r.new_data.login)}`;
  if (r.action !== 'UPDATE' || !r.old_data || !r.new_data) return r.table_name === 'stock_movements' && r.new_data?.comment ? esc(r.new_data.comment) : '';
  return Object.keys(r.new_data).filter((k) => !AUDIT_SKIP.has(k) && JSON.stringify(r.old_data[k]) !== JSON.stringify(r.new_data[k]))
    .map((k) => `<div><span class="muted">${esc(AUDIT_FIELDS[k] ?? k)}:</span> ${esc(short(r.old_data[k]))} → <b>${esc(short(r.new_data[k]))}</b></div>`).join('');
}

async function renderAudit(el) {
  const users = await api('/users');
  const qs = new URLSearchParams(Object.entries({ from: A.from, to: A.to, user_id: A.user, table: A.table }).filter(([, v]) => v));
  const rows = await api('/audit?' + qs);
  el.innerHTML = `
    <p class="muted">Кто, когда и что сделал. Записи нельзя изменить или удалить. Видит только руководитель.</p>
    <div class="filters">
      <div class="period-picker"><span>Период:</span><input type="date" id="a-from" value="${A.from}"><span>|</span><input type="date" id="a-to" value="${A.to}"></div>
      <select id="a-user">${opts(users.map((u) => ({ id: u.id, name: u.full_name })), 'Сотрудник: все')}</select>
      <select id="a-table"><option value="">Раздел: все</option>${Object.entries(AUDIT_TABLES).map(([k, t]) => `<option value="${k}">${t}</option>`).join('')}</select>
      <span class="muted">${rows.length === 1000 ? 'Показаны последние 1000 записей — сузьте период' : `Записей: ${rows.length}`}</span>
    </div>
    <div class="table-wrap">${table([
      { t: 'Когда', v: (r) => new Date(r.at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'medium' }) },
      { t: 'Кто', v: (r) => esc(r.user_name ?? (r.table_name === 'reviews' || r.table_name === 'leads' ? 'покупатель' : r.app_user_id ? '#' + r.app_user_id : 'система')) },
      { t: 'Раздел', v: (r) => esc(AUDIT_TABLES[r.table_name] ?? r.table_name) },
      { t: 'Действие', v: (r) => badgeOf(...(AUDIT_ACTIONS[r.action] ?? [esc(r.action), 'gray'])) },
      { t: 'Что', v: (r) => auditObject(r) },
      { t: 'Изменения', v: (r) => `${auditChanges(r)}${r.old_data || r.new_data ? `<details class="audit-raw"><summary>все данные</summary><pre>${esc(JSON.stringify({ было: r.old_data ?? undefined, стало: r.new_data ?? undefined }, null, 1))}</pre></details>` : ''}` },
    ], rows, (r) => (r.action === 'LOGIN_FAILED' || r.action === 'DELETE' ? 'class="row-new"' : ''))}</div>`;
  $('#a-user', el).value = A.user;
  $('#a-table', el).value = A.table;
  for (const [sel, k] of [['#a-from', 'from'], ['#a-to', 'to'], ['#a-user', 'user'], ['#a-table', 'table']]) {
    $(sel, el).addEventListener('change', (e) => { A[k] = e.target.value; renderAudit(el).catch((x) => showError(x)); });
  }
}

// ================= Безопасность: обзор входов, журнал действий, оповещения в Telegram (руководитель) =================
let secTab = 'overview';
const uaShort = (ua) => {
  const s = String(ua ?? '');
  const os = /Windows/.test(s) ? 'Windows' : /Android/.test(s) ? 'Android' : /iPhone|iPad/.test(s) ? 'iPhone/iPad' : /Mac OS/.test(s) ? 'Mac' : /Linux/.test(s) ? 'Linux' : '';
  const br = /YaBrowser/.test(s) ? 'Яндекс' : /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Chrome\//.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : '';
  return [br, os].filter(Boolean).join(', ') || (s ? 'программа / скрипт' : '—');
};

async function pageSecurity() {
  const tabs = [['overview', '📊 Обзор'], ['audit', '🧾 Журнал действий'], ['telegram', '✈️ Оповещения в Telegram']];
  main.innerHTML = `
    <div class="header"><h1>🛡 Безопасность</h1>
      <div class="header-right"><div class="tabs">${tabs.map(([k, t]) => `<button class="tab ${k === secTab ? 'active' : ''}" data-sec="${k}">${t}</button>`).join('')}</div></div></div>
    <div id="sec-body"><p class="empty">Загрузка…</p></div>`;
  $$('[data-sec]').forEach((b) => b.addEventListener('click', () => { secTab = b.dataset.sec; pageSecurity().catch((x) => showError(x)); }));
  const el = $('#sec-body');
  if (secTab === 'audit') return renderAudit(el);
  if (secTab === 'telegram') return renderTelegram(el);
  return renderSecOverview(el);
}

async function renderSecOverview(el) {
  const [o, s] = await Promise.all([api('/security/overview'), api('/security/settings')]);
  const tgOn = s.tg_token && s.tg_chat_id;
  el.innerHTML = `
    <div class="site-card ${tgOn ? '' : 'sec-warn'}">${tgOn
      ? `✈️ Оповещения в Telegram включены${s.status?.at ? ` · последнее сообщение ${new Date(s.status.at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })} — ${s.status.ok ? 'доставлено' : `<b style="color:var(--red)">ошибка: ${esc(s.status.error)}</b>`}` : ''}`
      : '⚠️ Оповещения в Telegram не подключены — о попытке взлома вы узнаете, только зайдя сюда. <a href="#" data-go-tg>Подключить →</a>'}</div>
    <h2 class="sec-h">⛔ Заблокированы сейчас</h2>
    ${o.blocked.length ? `<div class="table-wrap">${table([
      { t: 'Адрес', v: (b) => `<code>${esc(b.ip)}</code>` }, { t: 'Неудачных попыток', num: true, v: (b) => b.n },
      { t: 'До', v: (b) => new Date(b.until).toLocaleTimeString('ru-RU', { timeStyle: 'short' }) },
      { t: '', v: (b) => `<button class="btn btn-sm" data-unblock="${esc(b.ip)}">Разблокировать</button>` },
    ], o.blocked)}</div>` : '<p class="muted">Никого. После 10 неудачных попыток вход с адреса блокируется на 15 минут.</p>'}
    <h2 class="sec-h">🚫 Неудачные входы за 7 дней</h2>
    ${table([
      { t: 'Адрес', v: (f) => `<code>${esc(f.ip ?? '—')}</code>` }, { t: 'Попыток', num: true, v: (f) => (f.n >= 5 ? `<b style="color:var(--red)">${f.n}</b>` : f.n) },
      { t: 'Какие логины пробовали', v: (f) => esc((f.logins ?? []).join(', ') || '—') },
      { t: 'Последняя', v: (f) => new Date(f.last_at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) },
    ], o.failed)}
    <p class="muted">Пара ошибок — обычно опечатка сотрудника. Десятки попыток с чужого адреса или неизвестные логины — кто-то подбирает пароль.</p>
    <h2 class="sec-h">🔑 Последние входы</h2>
    ${table([
      { t: 'Когда', v: (l) => new Date(l.at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) },
      { t: 'Сотрудник', v: (l) => `${esc(l.full_name ?? '—')}${l.role && l.role !== 'manager' ? ` <span class="muted">(${ROLE[l.role].toLowerCase()})</span>` : ''}` },
      { t: 'Адрес', v: (l) => `<code>${esc(l.ip ?? '—')}</code>` }, { t: 'Устройство', v: (l) => esc(uaShort(l.ua)) },
    ], o.logins)}`;
  $('[data-go-tg]', el)?.addEventListener('click', (e) => { e.preventDefault(); secTab = 'telegram'; pageSecurity().catch((x) => showError(x)); });
  $$('[data-unblock]', el).forEach((b) => b.addEventListener('click', async () => {
    try { await api('/security/unblock', { ip: b.dataset.unblock }); toast('Адрес разблокирован', 'success'); await renderSecOverview(el); } catch (x) { showError(x); }
  }));
}

async function renderTelegram(el) {
  const s = await api('/security/settings');
  const al = s.alerts ?? {};
  el.innerHTML = `
    <div class="site-card">
      <h3>Как подключить (5 минут)</h3>
      <ol class="sec-steps">
        <li>В Telegram откройте <b>@BotFather</b> → команда <b>/newbot</b> → придумайте имя. BotFather пришлёт <b>токен</b> вида <code>123456789:AA…</code>.</li>
        <li>Вставьте токен ниже.</li>
        <li>Откройте своего бота в Telegram и нажмите <b>Start</b> (или добавьте бота в группу руководства и напишите там любое сообщение).</li>
        <li>Нажмите <b>«🔎 Найти чат»</b> и выберите чат из списка — ID подставится сам.</li>
        <li><b>«💾 Сохранить»</b>, затем <b>«✈️ Отправить проверку»</b> — в чат придёт сообщение.</li>
      </ol>
    </div>
    <form id="tg" class="site-card" autocomplete="off">
      <div class="form-grid">
        <label class="field"><span>Токен бота ${s.tg_token ? `(сохранён: <code>${esc(s.tg_token)}</code>)` : ''}</span>
          <input name="tg_token" type="password" autocomplete="off" placeholder="${s.tg_token ? 'оставьте пустым, чтобы не менять' : '123456789:AA…'}"></label>
        <label class="field"><span>ID чата</span><input name="tg_chat_id" value="${esc(s.tg_chat_id ?? '')}" placeholder="например 123456789 или -100…"></label>
      </div>
      <div id="tg-chats"></div>
      <div class="field"><span>О чём сообщать</span>
        <div class="perm-checks">
          <label><input type="checkbox" name="bruteforce" ${al.bruteforce !== false ? 'checked' : ''}> <b>Подбор пароля</b><span class="muted">5 неудачных попыток входа с одного адреса за 15 минут</span></label>
          <label><input type="checkbox" name="new_ip" ${al.new_ip !== false ? 'checked' : ''}> <b>Вход с нового адреса</b><span class="muted">сотрудник вошёл с адреса, с которого не входил полгода</span></label>
          <label><input type="checkbox" name="accounts" ${al.accounts !== false ? 'checked' : ''}> <b>Сотрудники и доступы</b><span class="muted">новый сотрудник, права, сброс и смена пароля, отключение</span></label>
        </div></div>
      <p class="error"></p>
      <div class="filters" style="margin:0">
        <button type="button" class="btn btn-sm" id="tg-find">🔎 Найти чат</button>
        <button type="submit" class="btn btn-primary btn-sm">💾 Сохранить</button>
        <button type="button" class="btn btn-sm" id="tg-test" ${s.tg_token && s.tg_chat_id ? '' : 'disabled'}>✈️ Отправить проверку</button>
        ${s.tg_token ? '<button type="button" class="btn btn-sm" id="tg-off">Отключить</button>' : ''}
      </div>
      ${s.status?.at ? `<p class="muted">Последняя отправка: ${new Date(s.status.at).toLocaleString('ru-RU')} — ${s.status.ok ? 'доставлено' : `ошибка: ${esc(s.status.error)}`}</p>` : ''}
      <p class="muted">Токен — ключ от бота: в программе он показывается только скрытым и в журнал действий не попадает. Если токен утёк — в @BotFather команда /revoke выдаст новый.</p>
    </form>`;
  const f = $('#tg', el);
  $('#tg-find', el).addEventListener('click', async (e) => {
    e.target.disabled = true;
    try {
      const chats = await api('/security/telegram/chats', { tg_token: f.tg_token.value.trim() || null });
      $('#tg-chats', el).innerHTML = chats.length
        ? `<div class="tg-chats"><span class="muted">Выберите чат:</span>${chats.map((c) => `<button type="button" class="btn btn-sm" data-chat="${esc(c.id)}">${c.type === 'private' ? '👤' : '👥'} ${esc(c.title)} <span class="muted">${esc(c.id)}</span></button>`).join('')}</div>`
        : '<p class="error">Боту пока никто не писал. Откройте бота в Telegram, нажмите Start (или напишите в группе, куда его добавили) и нажмите «Найти чат» ещё раз.</p>';
      $$('[data-chat]', el).forEach((b) => b.addEventListener('click', () => { f.tg_chat_id.value = b.dataset.chat; toast('ID чата подставлен — нажмите «Сохранить»', 'success'); }));
    } catch (x) { showError(x, $('.error', f)); } finally { e.target.disabled = false; }
  });
  onSubmit(f, async (d) => {
    const body = { tg_chat_id: d.tg_chat_id.trim() || null, alerts: { bruteforce: !!d.bruteforce, new_ip: !!d.new_ip, accounts: !!d.accounts } };
    if (d.tg_token.trim()) body.tg_token = d.tg_token.trim();
    await api('/security/settings', body);
    toast('Сохранено', 'success');
    await renderTelegram(el);
  });
  $('#tg-test', el).addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { await api('/security/telegram/test', {}); toast('Проверочное сообщение отправлено — посмотрите в Telegram', 'success'); } catch (x) { showError(x, $('.error', f)); } finally { e.target.disabled = false; }
  });
  $('#tg-off', el)?.addEventListener('click', async () => {
    if (!confirm('Отключить оповещения и удалить токен бота?')) return;
    try { await api('/security/settings', { tg_token: null, tg_chat_id: null }); toast('Оповещения отключены', 'success'); await renderTelegram(el); } catch (x) { showError(x); }
  });
}

// ================= Сотрудники (руководитель) =================
const permFields = (u) => `
  <div class="field scope-field" style="grid-column:1/-1"><span>Права (кроме продаж)</span>
    <div class="perm-checks">${Object.entries(PERMS).map(([k, [t, hint]]) => `<label title="${esc(hint)}"><input type="checkbox" name="perms" value="${k}"
      ${u.perms?.includes(k) ? 'checked' : ''}> <b>${t}</b><span class="muted">${hint}</span></label>`).join('')}</div></div>`;
const readPerms = (m) => $$('[name=perms]:checked', m).map((cb) => cb.value);
const permsText = (u) => (u.role !== 'manager' ? 'все' : u.perms?.length ? u.perms.map((k) => PERMS[k][0]).join(', ') : '<span class="muted">только продажи</span>');
const scopeFields = (u) => `
  <label class="field scope-field"><span>Видит заказы</span><select name="orders_scope">
    ${Object.entries(SCOPES.orders).map(([k, t]) => `<option value="${k}" ${u.orders_scope === k ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
  <div class="field scope-field" style="grid-column:1/-1"><span>Видит остатки городов (свой город — всегда)</span>
    <div class="row-checks">${dicts.cities.map((c) => `<label><input type="checkbox" name="stock_cities" value="${c.id}"
      ${u.stock_cities?.includes(c.id) ? 'checked' : ''}> ${esc(c.name)}</label>`).join('')}</div></div>`;
// Свой город отмечен и заблокирован: его остатки менеджер видит всегда
const markOwnCity = (m, cityId) => $$('[name=stock_cities]', m).forEach((cb) => {
  const own = cb.value === String(cityId);
  cb.disabled = own;
  if (own) cb.checked = true;
});
const readStockCities = (m, cityId) => $$('[name=stock_cities]:checked', m).map((cb) => Number(cb.value)).filter((id) => id !== Number(cityId));
const stockCitiesText = (u) => {
  const names = dicts.cities.filter((c) => c.id === u.city_id || u.stock_cities.includes(c.id)).map((c) => c.name);
  return names.length === dicts.cities.length ? 'все города' : names.join(', ');
};

async function pageUsers() {
  const rows = await api('/users');
  const reload = async (msg) => { toast(msg, 'success'); closeModal(); dicts = await api('/dicts'); await pageUsers(); };
  main.innerHTML = `
    <div class="header"><h1>👥 Сотрудники</h1>
      <div class="header-right"><button class="btn btn-primary btn-sm" id="u-add">➕ Добавить сотрудника</button></div></div>
    <div class="table-wrap">${table([
      { t: 'Имя', v: (u) => `<b>${esc(u.full_name)}</b>` },
      { t: 'Роль', v: (u) => `<span class="badge ${u.role === 'manager' ? 'badge-gray' : 'badge-blue'}">${ROLE[u.role]}</span>` },
      { t: 'Город', v: (u) => esc(u.city ?? 'все города') }, { t: 'Телефон', v: (u) => esc(u.phone) },
      { t: 'Логин', v: (u) => (u.login ? esc(u.login) : '<span class="muted">нет входа</span>') },
      { t: 'Видит заказы', v: (u) => (u.role !== 'manager' ? 'все' : esc(SCOPES.orders[u.orders_scope])) },
      { t: 'Видит остатки', v: (u) => (u.role !== 'manager' ? 'все' : esc(stockCitiesText(u))) },
      { t: 'Права', v: (u) => permsText(u) },
      { t: 'Статус', v: (u) => (u.active ? '<span class="badge badge-green">Работает</span>' : '<span class="badge badge-red">Отключён</span>')
          + (u.must_change_password ? '<div class="muted">ждёт смены пароля</div>' : '') },
      { t: '', v: (u) => `${u.role === 'manager' ? `<button class="btn btn-sm" data-access="${u.id}">⚙️ Доступы</button>` : ''}
          <button class="btn btn-sm" data-pw="${u.id}">🔑 ${u.login ? 'Логин' : 'Дать доступ'}</button>
          ${u.login && u.id !== me.id ? `<button class="btn btn-sm" data-reset="${u.id}" title="Выдать временный пароль">♻️ Сбросить пароль</button>` : ''}
          ${u.twofa && u.id !== me.id ? `<button class="btn btn-sm" data-tfr="${u.id}" title="Сбросить привязку Telegram">🔐 Сбросить 2FA</button>` : ''}
          <button class="btn btn-sm" data-active="${u.id}">${u.active ? '⛔ Отключить' : '✅ Включить'}</button>` },
    ], rows)}</div>`;

  $('#u-add').addEventListener('click', () => {
    const m = openModal(`${modalHead('Новый сотрудник')}
      <form id="f" style="display:contents" autocomplete="off"><div class="modal-body">
        <div class="form-grid">
          <label class="field"><span>Имя *</span><input name="full_name" required></label>
          <label class="field"><span>Телефон</span><input name="phone"></label>
          <label class="field"><span>Роль</span><select name="role" id="f-role"><option value="manager">Менеджер</option><option value="owner">Руководитель</option><option value="admin">Администратор</option></select></label>
          <label class="field" id="f-city-wrap"><span>Город</span><select name="city_id" id="f-city">${opts(dicts.cities)}</select></label>
          ${scopeFields({ orders_scope: 'own', stock_cities: [] })}
          ${permFields({ perms: [] })}
          <label class="field"><span>Логин *</span><input name="login" required></label>
          <label class="field"><span>Пароль * (от 8 символов)</span><input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
        </div><p class="error"></p></div>
        <div class="modal-footer"><button type="button" class="btn" data-close>Отмена</button><button type="submit" class="btn btn-primary">Добавить</button></div>
      </form>`, true);
    // Руководителю город и доступы не нужны: он видит всё
    $('#f-role', m).addEventListener('change', (e) => {
      $$('#f-city-wrap, .scope-field', m).forEach((el) => { el.hidden = e.target.value !== 'manager'; });
    });
    markOwnCity(m, $('#f-city', m).value);
    $('#f-city', m).addEventListener('change', (e) => markOwnCity(m, e.target.value));
    onSubmit($('#f', m), async (d) => {
      await api('/users', { ...d, city_id: Number(d.city_id), stock_cities: readStockCities(m, d.city_id), perms: readPerms(m) });
      await reload(`Сотрудник ${d.full_name} добавлен, логин: ${d.login.trim().toLowerCase()}`);
    });
  });

  $$('[data-pw]').forEach((b) => b.addEventListener('click', () => {
    const u = rows.find((x) => x.id === Number(b.dataset.pw));
    const m = openModal(`${modalHead(`Вход для: ${esc(u.full_name)}`)}
      <form id="f" style="display:contents" autocomplete="off"><div class="modal-body"><div class="form-grid">
        <label class="field"><span>Логин</span><input name="login" required value="${esc(u.login ?? '')}"></label>
        <label class="field"><span>Новый пароль (от 8 символов)</span><input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
      </div><p class="error"></p></div>
      <div class="modal-footer"><button type="button" class="btn" data-close>Отмена</button><button type="submit" class="btn btn-primary">Сохранить</button></div></form>`, true);
    onSubmit($('#f', m), async (d) => {
      await api(`/users/${u.id}/login`, d);
      await reload(`${u.full_name}: логин и пароль сохранены`);
    });
  }));

  // Сброс: сервер придумывает временный пароль, показываем его один раз — руководитель передаёт сотруднику
  $$('[data-reset]').forEach((b) => b.addEventListener('click', async () => {
    const u = rows.find((x) => x.id === Number(b.dataset.reset));
    if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Точно сбросить?'; return; }
    try {
      const { password } = await api(`/users/${u.id}/reset-password`, {});
      openModal(`${modalHead(`Пароль сброшен: ${esc(u.full_name)}`)}
        <div class="modal-body">
          <p>Передайте сотруднику логин и временный пароль. При входе программа попросит задать свой пароль.</p>
          <div class="temp-pw"><span>Логин: <b>${esc(u.login)}</b></span><span>Пароль: <b id="tmp-pw">${esc(password)}</b></span>
            <button type="button" class="btn btn-sm" id="tmp-copy">📋 Скопировать</button></div>
          <p class="muted">Пароль показан один раз. Прежний вход сотрудника на всех устройствах закрыт.</p>
        </div>
        <div class="modal-footer"><button type="button" class="btn btn-primary" data-close>Готово</button></div>`, true);
      $('#tmp-copy').addEventListener('click', () => navigator.clipboard?.writeText(`Логин: ${u.login}\nПароль: ${password}`)
        .then(() => toast('Скопировано', 'success'), () => toast('Не удалось скопировать — перепишите вручную', 'error')));
      await pageUsers();
    } catch (x) { showError(x); }
  }));

  // Сброс 2FA: сотрудник потерял Telegram — снимаем привязку, при следующем входе 2FA не спросят
  $$('[data-tfr]').forEach((b) => b.addEventListener('click', async () => {
    const u = rows.find((x) => x.id === Number(b.dataset.tfr));
    if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Точно сбросить 2FA?'; return; }
    try { await api(`/users/${u.id}/2fa-reset`, {}); await reload(`${u.full_name}: двухфакторный вход сброшен`); }
    catch (x) { showError(x); }
  }));

  $$('[data-access]').forEach((b) => b.addEventListener('click', () => {
    const u = rows.find((x) => x.id === Number(b.dataset.access));
    const m = openModal(`${modalHead(`Доступы: ${esc(u.full_name)} (${esc(u.city)})`)}
      <form id="f" style="display:contents"><div class="modal-body">
        <div class="form-grid">${scopeFields(u)}${permFields(u)}</div>
        <p class="muted">Отменять менеджер может только свои заказы, даже если видит чужие. Закуп и маржу, сотрудников и их доступы видит только руководитель.</p>
        <p class="error"></p></div>
      <div class="modal-footer"><button type="button" class="btn" data-close>Отмена</button><button type="submit" class="btn btn-primary">Сохранить</button></div></form>`, true);
    markOwnCity(m, u.city_id);
    onSubmit($('#f', m), async (d) => {
      await api(`/users/${u.id}/access`, { orders_scope: d.orders_scope, stock_cities: readStockCities(m, u.city_id), perms: readPerms(m) });
      await reload(`${u.full_name}: доступы сохранены`);
    });
  }));

  $$('[data-active]').forEach((b) => b.addEventListener('click', async () => {
    const u = rows.find((x) => x.id === Number(b.dataset.active));
    try {
      await api(`/users/${u.id}/active`, { active: !u.active });
      await reload(`${u.full_name}: ${u.active ? 'доступ отключён' : 'доступ включён'}`);
    } catch (x) { showError(x); }
  }));
}

// ================= Справочники (руководитель) =================
const REF_KINDS = [
  ['sources', 'Источники заказа'], ['payment_methods', 'Способы оплаты'],
  ['delivery_methods', 'Способы доставки'], ['client_cities', 'Населённые пункты'],
];
let refKind = 'sources';

async function pageRefs() {
  const rows = await api('/refs/' + refKind);
  const title = REF_KINDS.find(([k]) => k === refKind)[1];
  main.innerHTML = `
    <div class="header"><h1>📚 Справочники</h1>
      <div class="header-right"><div class="tabs">${REF_KINDS.map(([k, t]) =>
        `<button class="tab ${k === refKind ? 'active' : ''}" data-kind="${k}">${t}</button>`).join('')}</div></div></div>
    <form class="filters" id="ref-add" autocomplete="off">
      ${refKind === 'client_cities' ? `<select name="region_id">${opts(dicts.regions, '— область —')}</select>` : ''}
      <input name="name" placeholder="Добавить в «${title}»…" style="flex:1;min-width:240px">
      <button type="submit" class="btn btn-primary btn-sm">➕ Добавить</button><span class="error"></span>
    </form>
    <div class="table-wrap">${table([
      { t: 'Название', v: (r) => `<input class="ref-name" value="${esc(r.name)}" style="width:100%;max-width:380px">` },
      ...(refKind === 'client_cities' ? [{ t: 'Область', v: (r) => esc(dicts.regions.find((x) => x.id === r.region_id)?.name ?? '— нет —') }] : []),
      { t: 'Статус', v: (r) => (r.active ? badgeOf('Используется', 'green') : badgeOf('Скрыт', 'gray')) },
      { t: '', v: (r) => `<button class="btn btn-sm" data-save="${r.id}">💾 Сохранить</button>
          <button class="btn btn-sm" data-toggle="${r.id}">${r.active ? '🙈 Скрыть' : '👁 Вернуть'}</button>` },
    ], rows)}</div>
    <p class="muted">Скрытые значения не предлагаются в новых заказах, но остаются в старых заказах и отчётах.
      Удалять нельзя: на них ссылаются заказы. Переименование меняет название и в старых заказах.</p>`;

  const refresh = async (msg) => { toast(msg, 'success'); dicts = await api('/dicts'); await pageRefs(); };
  $$('[data-kind]').forEach((b) => b.addEventListener('click', () => { refKind = b.dataset.kind; pageRefs().catch((x) => showError(x)); }));
  onSubmit($('#ref-add'), async (d) => {
    if (!d.name.trim()) throw new Error('Введите название');
    if (refKind === 'client_cities' && !d.region_id) throw new Error('Выберите область');
    await api('/refs/' + refKind, { name: d.name, region_id: d.region_id ? Number(d.region_id) : undefined });
    await refresh(`Добавлено: ${d.name.trim()}`);
  });
  $$('[data-save]').forEach((b) => b.addEventListener('click', async () => {
    const name = $('.ref-name', b.closest('tr')).value;
    try { await api(`/refs/${refKind}/${b.dataset.save}`, { name }); await refresh(`Сохранено: ${name.trim()}`); } catch (x) { showError(x); }
  }));
  $$('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
    const r = rows.find((x) => x.id === Number(b.dataset.toggle));
    try { await api(`/refs/${refKind}/${r.id}`, { active: !r.active }); await refresh(`${r.name}: ${r.active ? 'скрыт' : 'снова используется'}`); } catch (x) { showError(x); }
  }));
}

// ================= Заявки с сайта =================
// Видимость решает база: руководитель — все, менеджер — своего города и без города
const LEAD_STATUS = { new: ['Новая', 'red'], in_work: ['В работе', 'yellow'], done: ['Обработана', 'green'], rejected: ['Отказ', 'gray'] };
let leadTab = 'open';

async function pageLeads() {
  const all = await api('/leads');
  const rows = all.filter((r) => (leadTab === 'open' ? ['new', 'in_work'].includes(r.status) : leadTab === 'all' || r.status === leadTab));
  const count = (s) => all.filter((r) => s.includes(r.status)).length;
  main.innerHTML = `
    <div class="header"><h1>📥 Заявки с сайта</h1>
      <div class="header-right"><div class="tabs">${[['open', `Открытые (${count(['new', 'in_work'])})`], ['done', 'Обработанные'], ['rejected', 'Отказы'], ['all', 'Все']]
        .map(([k, t]) => `<button class="tab ${k === leadTab ? 'active' : ''}" data-ltab="${k}">${t}</button>`).join('')}</div></div></div>
    <div class="table-wrap">${table([
      { t: 'Дата', v: (r) => new Date(r.created_at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) },
      { t: 'Покупатель', v: (r) => `<b>${esc(r.name)}</b><div>${showPhone(r.phone)}</div>${r.lang === 'kk' ? '<span class="muted">🇰🇿 каз.</span>' : ''}` },
      { t: 'Город', v: (r) => esc(r.city ?? '—') },
      { t: 'Товар', v: (r) => (r.preorder ? `${badgeOf('🕒 Предзаказ', 'yellow')} ` : '') + (r.product ? `<a href="/product/${esc(r.product_slug)}/" target="_blank" rel="noopener">${esc(r.product)}</a>${r.variant ? `<div class="muted">${esc(r.variant)} · ${esc(r.sku)}</div>` : ''}` : '—') },
      { t: 'Комментарий покупателя', v: (r) => esc(r.message ?? '') + (r.utm?.utm_source ? `<div class="muted">реклама: ${esc(r.utm.utm_source)}${r.utm.utm_campaign ? ' / ' + esc(r.utm.utm_campaign) : ''}</div>` : '') },
      { t: 'Статус', v: (r) => `<select class="l-status">${Object.entries(LEAD_STATUS).map(([k, [t]]) => `<option value="${k}" ${k === r.status ? 'selected' : ''}>${t}</option>`).join('')}</select>
          <div class="muted">${esc(r.manager ?? '')}</div>` },
      { t: 'Заметка', v: (r) => `<input class="l-comment" value="${esc(r.comment ?? '')}" placeholder="Перезвонить в 19:00…" style="width:180px">` },
      { t: '', v: (r) => `<button class="btn btn-sm" data-lsave="${r.id}">💾</button>
          ${r.order_id ? `<span class="badge badge-green">Заказ №${r.order_id}</span>`
            : `<button class="btn btn-sm btn-primary" data-lorder="${r.id}" title="Мастер заказа с покупателем, товаром и комментарием из заявки">➕ Заказ</button>`}` },
    ], rows, (r) => (r.status === 'new' ? 'class="row-new"' : ''))}</div>
    <p class="muted">Заявку «взял в работу» — смените статус, в ней запишется ответственный. «➕ Заказ» откроет мастер с покупателем,
      товаром, цветом и комментарием из заявки и источником «Сайт»; после оформления заявка сама станет «Обработана».</p>`;

  $$('[data-ltab]').forEach((b) => b.addEventListener('click', () => { leadTab = b.dataset.ltab; pageLeads().catch((x) => showError(x)); }));
  $$('[data-lsave]').forEach((b) => b.addEventListener('click', async () => {
    const tr = b.closest('tr');
    try {
      await api('/leads/' + b.dataset.lsave, { status: $('.l-status', tr).value, comment: $('.l-comment', tr).value.trim() || null });
      toast('Заявка сохранена', 'success');
      await pageLeads();
    } catch (x) { showError(x); }
  }));
  $$('[data-lorder]').forEach((b) => b.addEventListener('click', () => {
    const r = all.find((x) => x.id === Number(b.dataset.lorder));
    openCreate({ phone: r.phone, first_name: r.name }, null, r).catch((x) => showError(x));
  }));
}

// ================= Отзывы о товарах =================
// Новый отзыв с сайта не виден покупателям, пока руководитель его не опубликует
const REVIEW_STATUS = { new: ['Новый', 'red'], approved: ['Опубликован', 'green'], rejected: ['Отклонён', 'gray'] };
let reviewTab = 'new';

async function pageReviews() {
  const all = await api('/reviews');
  const rows = all.filter((r) => reviewTab === 'all' || r.status === reviewTab);
  const count = (st) => all.filter((r) => r.status === st).length;
  const stars = (n) => `<span class="stars-crm" title="${n} из 5">${'★'.repeat(n)}<span>${'★'.repeat(5 - n)}</span></span>`;
  main.innerHTML = `
    <div class="header"><h1>⭐ Отзывы о товарах</h1>
      <div class="header-right"><div class="tabs">${[['new', `Новые (${count('new')})`], ['approved', `Опубликованные (${count('approved')})`], ['rejected', 'Отклонённые'], ['all', 'Все']]
        .map(([k, t]) => `<button class="tab ${k === reviewTab ? 'active' : ''}" data-rtab="${k}">${t}</button>`).join('')}</div></div></div>
    <div class="table-wrap">${table([
      { t: 'Дата', v: (r) => new Date(r.created_at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) },
      { t: 'Товар', v: (r) => `<a href="/product/${esc(r.product_slug)}/#reviews" target="_blank" rel="noopener">${esc(r.product)}</a>` },
      { t: 'Покупатель', v: (r) => `<b>${esc(r.name)}</b>${r.lang === 'kk' ? '<div class="muted">🇰🇿 каз.</div>' : ''}` },
      { t: 'Оценка', v: (r) => stars(r.rating) },
      { t: 'Отзыв', v: (r) => `<div class="review-text">${esc(r.body)}</div>` },
      { t: 'Статус', v: (r) => badgeOf(...REVIEW_STATUS[r.status]) + (r.moderator ? `<div class="muted">${esc(r.moderator)}</div>` : '') },
      { t: '', v: (r) => (can('reviews') ? `<div class="row-actions" style="margin:0">
          ${r.status !== 'approved' ? `<button class="btn btn-sm btn-primary" data-rset="approved" data-id="${r.id}">✓ Опубликовать</button>` : ''}
          ${r.status !== 'rejected' ? `<button class="btn btn-sm" data-rset="rejected" data-id="${r.id}">✕ Отклонить</button>` : ''}
          <button class="btn btn-sm" data-rdel="${r.id}" title="Удалить совсем">🗑</button></div>` : '') },
    ], rows, (r) => (r.status === 'new' ? 'class="row-new"' : ''))}</div>
    <p class="muted">Отзывы оставляют покупатели внизу страницы товара. На сайте — только опубликованные: под товаром и случайные на главной.
      ${can('reviews') ? 'Отклонённый отзыв можно опубликовать позже; удалённый — не вернуть.' : 'Публикует отзывы руководитель или сотрудник с правом «Отзывы».'}</p>`;

  const reload = async (msg) => { toast(msg, 'success'); await refreshLeadCount(); await pageReviews(); };
  $$('[data-rtab]').forEach((b) => b.addEventListener('click', () => { reviewTab = b.dataset.rtab; pageReviews().catch((x) => showError(x)); }));
  $$('[data-rset]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/reviews/${b.dataset.id}`, { status: b.dataset.rset }); await reload(b.dataset.rset === 'approved' ? 'Отзыв опубликован — на сайте появится в течение минуты' : 'Отзыв отклонён'); } catch (x) { showError(x); }
  }));
  // Удаление в два нажатия, без системного окна подтверждения
  $$('[data-rdel]').forEach((b) => b.addEventListener('click', async () => {
    if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Удалить?'; return; }
    try { await api(`/reviews/${b.dataset.rdel}/delete`, {}); await reload('Отзыв удалён'); } catch (x) { showError(x); }
  }));
}

// ================= Формы-карточки для филиалов и сайта (руководитель) =================
// Поле: [имя, подпись, подсказка, вид]; вид: text, wide (во всю ширину), area (несколько строк), big (длинный текст), check, num, page (выбор страницы)
let sitePages = []; // страницы сайта для выбора в «Вопросах и ответах»
function fieldHtml(r, [k, t, ph = '', kind = 'text'], disabled = false) {
  const v = r[k] ?? '';
  const dis = disabled ? 'disabled' : '';
  if (kind === 'check') return `<label class="field-check"><input type="checkbox" name="${k}" ${r[k] ? 'checked' : ''} ${dis}> ${t}</label>`;
  if (kind === 'area' || kind === 'big') {
    return `<label class="field" style="grid-column:1/-1"><span>${t}</span><textarea name="${k}" rows="${kind === 'big' ? 8 : 2}" placeholder="${esc(ph)}" ${dis}>${esc(v)}</textarea></label>`;
  }
  if (kind === 'page') {
    return `<label class="field"><span>${t}</span><select name="${k}" ${dis}><option value="">Общие: главная, товары, доставка</option>
      ${sitePages.map((pg) => `<option value="${pg.id}" ${pg.id === r[k] ? 'selected' : ''}>Страница «${esc(pg.title)}»</option>`).join('')}</select></label>`;
  }
  return `<label class="field" ${kind === 'wide' ? 'style="grid-column:1/-1"' : ''}><span>${t}</span><input name="${k}" value="${esc(v)}" placeholder="${esc(ph)}" ${kind === 'num' ? 'inputmode="decimal"' : ''} ${dis}></label>`;
}
// Значения формы для API: галочки — да/нет, числа — число или пусто; заблокированные поля не отправляем
const readFields = (f, fields) => Object.fromEntries(fields.filter(([k]) => f.elements[k] && !f.elements[k].disabled).map(([k, , , kind]) => {
  const el = f.elements[k];
  if (kind === 'check') return [k, el.checked];
  if (kind === 'num' || kind === 'page') return [k, el.value.trim() ? Number(el.value.replace(',', '.')) : null];
  return [k, el.value.trim()];
}));

// Список карточек: o.head(r) — заголовок, o.locked(r, k) — поле нельзя менять, o.canDelete(r)
function contentCards(kind, rows, fields, o, reload) {
  const html = rows.map((r) => `<form class="site-card" data-sid="${r.id}" autocomplete="off">
      <h3>${o.head(r)}</h3>
      <div class="form-grid" style="grid-template-columns:repeat(auto-fill,minmax(220px,1fr))">
        ${fields.map((fl) => fieldHtml(r, fl, o.locked?.(r, fl[0]))).join('')}</div>
      ${o.extra?.(r) ?? ''}
      <div class="filters" style="margin:0"><button type="submit" class="btn btn-primary btn-sm">💾 Сохранить</button>
        ${o.canDelete?.(r) ? `<button type="button" class="btn btn-sm" data-del="${r.id}">🗑 Удалить</button>` : ''}<span class="error"></span></div>
    </form>`).join('');
  const bind = () => {
    $$('[data-sid]').forEach((f) => onSubmit(f, async () => {
      await api(`/site-info/${kind}/${f.dataset.sid}`, readFields(f, fields));
      toast('Сохранено. Сайт обновится в течение 30 секунд', 'success');
      await reload();
    }));
    $$('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Удалить безвозвратно?')) return;
      try { await api(`/site-info/${kind}/${b.dataset.del}/delete`, {}); toast('Удалено', 'success'); await reload(); } catch (x) { showError(x); }
    }));
  };
  return [html, bind];
}

// Окно «добавить»: поля fields, после создания — reload
function openAdd(title, kind, fields, reload, slugFrom) {
  const m = openModal(`${modalHead(title)}
    <form id="f" style="display:contents" autocomplete="off"><div class="modal-body"><div class="form-grid">
      ${fields.map((fl) => fieldHtml({}, fl)).join('')}</div><p class="error"></p></div>
    <div class="modal-footer"><button type="button" class="btn" data-close>Отмена</button><button type="submit" class="btn btn-primary">Добавить</button></div></form>`, true);
  const f = $('#f', m);
  if (slugFrom) f.elements[slugFrom].addEventListener('input', (e) => { f.elements.slug.value = slugify(e.target.value); });
  onSubmit(f, async () => {
    await api('/site-info/' + kind, readFields(f, fields));
    closeModal();
    toast('Добавлено', 'success');
    await reload();
  });
}

// ================= Филиалы =================
// «Работает» — продажи, склад, сотрудники; «На сайте» — страница города и салон на сайте (нужен адрес страницы)
const BRANCH_FIELDS = [
  ['name', 'Название', 'Караганда'], ['active', 'Работает (продажи и склад)', '', 'check'], ['on_site', 'Показывать на сайте', '', 'check'],
  ['slug', 'Адрес страницы на сайте', 'karaganda'], ['name_in', 'Падеж: «в …»', 'Караганде'], ['name_kk', 'Атауы (каз.)', 'Қарағанды'],
  ['name_kk_in', 'Каз.: «…да»', 'Қарағандыда'], ['address', 'Адрес салона', 'ул. Абая 10, ТЦ …'], ['address_kk', 'Мекенжай (каз.)', 'Абай к-сі 10'],
  ['phone', 'Телефон (11 цифр)', '77001234567'], ['whatsapp', 'WhatsApp (11 цифр)', '77001234567'],
  ['opening_hours', 'Часы работы', 'Mo-Su 10:00-20:00'], ['lat', 'Широта', '43.238', 'num'], ['lng', 'Долгота', '76.889', 'num'],
  ['map_url', 'Ссылка на 2ГИС / карту', 'https://2gis.kz/…'],
  ['tg_chat_id', 'Telegram-чат для заявок (ID)', '-1001234567890'],
];

async function pageBranches() {
  const rows = await api('/site-info/cities');
  const reload = async () => { dicts = await api('/dicts'); await pageBranches(); };
  const [cards, bind] = contentCards('cities', rows, BRANCH_FIELDS, {
    head: (r) => `${esc(r.name)} ${r.active ? badgeOf('Работает', 'green') : badgeOf('Выключен', 'gray')}
      ${r.active && r.on_site && r.slug ? `<a class="muted" href="/${esc(r.slug)}/" target="_blank" rel="noopener">на сайте: /${esc(r.slug)}/ ↗</a>`
        : badgeOf('Нет на сайте', 'gray')} <span class="muted">на складе: ${r.stock} шт.</span>`,
  }, reload);
  main.innerHTML = `
    <div class="header"><h1>🏢 Филиалы</h1>
      <div class="header-right"><button class="btn btn-primary btn-sm" id="b-new">➕ Новый филиал</button></div></div>
    ${cards}
    <p class="muted">Выключенный филиал пропадает из заказов, склада и сайта; его заказы и отчёты остаются. Выключить можно только с пустым складом —
      сначала переместите остатки в «📦 Склад». Новый филиал появится на сайте, когда заполнен адрес страницы.
      Часы работы — в формате schema.org: Mo-Fr 10:00-19:00, Sa-Su 11:00-18:00. Координаты нужны для карточки салона в Google и Яндексе.</p>
    <p class="muted">Заявки с сайта приходят в Telegram-чат филиала. Добавьте бота из «🛡 Безопасность» в группу филиала, напишите в группе любое сообщение, затем в «Безопасности» нажмите «🔎 Найти чат»: ID группы — серое число рядом с её названием (начинается с минуса). Скопируйте его сюда, в «Безопасности» при этом ничего сохранять не нужно. Пустое поле — заявки только в CRM.</p>`;
  bind();
  $('#b-new').addEventListener('click', () => openAdd('Новый филиал', 'cities',
    [['name', 'Название города *', 'Караганда'], ['slug', 'Адрес страницы на сайте', 'karaganda'], ['name_in', 'Падеж: «в …»', 'Караганде']],
    reload, 'name'));
}

// ================= Акции: товары со скидкой на срок =================
const PROMO_STATUS = { planned: ['Запланирована', 'blue'], running: ['Идёт', 'green'], ended: ['Закончилась', 'gray'], off: ['Выключена', 'gray'] };
const promoBadge = (s) => badgeOf(...PROMO_STATUS[s]);
const promoCities = (ids) => (ids.length ? ids.map((id) => esc(dicts.cities.find((c) => c.id === id)?.name ?? '#' + id)).join(', ') : 'Все города');

async function pagePromotions() {
  const rows = await api('/promotions');
  main.innerHTML = `
    <div class="header"><h1>🏷 Акции</h1>
      <div class="header-right">${can('products') ? '<button class="btn btn-primary btn-sm" id="pr-new">➕ Новая акция</button>' : ''}</div></div>
    <div class="table-wrap">${table([
      { t: 'Акция', v: (r) => `<b>${esc(r.name)}</b>` }, { t: 'Сроки', v: (r) => `${dateRu(r.starts_on)} — ${dateRu(r.ends_on)}` },
      { t: 'Скидка', v: (r) => (r.discount_pct ? `−${Number(r.discount_pct)}%` : 'своя цена') }, { t: 'Товаров', num: true, v: (r) => r.items },
      { t: 'Города', v: (r) => promoCities(r.city_ids) }, { t: 'Статус', v: (r) => promoBadge(r.status) },
    ], rows, (r) => `class="click" data-id="${r.id}"`)}</div>
    <p class="muted">Цена по акции действует в заказах выбранных городов и на сайте (РРЦ зачёркнута). Если товар в нескольких идущих акциях — берётся самая низкая цена.
      Своя цена товара важнее процента акции.${can('products') ? '' : ' Акции ведёт руководитель или сотрудник с правом «Товары».'}</p>`;
  $$('tr[data-id]', main).forEach((tr) => tr.addEventListener('click', () => openPromotion(Number(tr.dataset.id))));
  $('#pr-new')?.addEventListener('click', () => openPromotion(null));
}

async function openPromotion(id) {
  const today = new Date().toLocaleDateString('sv-SE');
  const [pr, products] = await Promise.all([
    id ? api('/promotions/' + id) : { name: '', starts_on: today, ends_on: today, discount_pct: null, city_ids: [], active: true, items: [] },
    api('/products'),
  ]);
  const lock = can('products') ? '' : 'disabled';
  const items = pr.items.map((i) => ({ ...i }));
  const m = openModal(`${modalHead(id ? `🏷 ${esc(pr.name)} ${promoBadge(pr.status)}` : '🏷 Новая акция')}
    <form class="modal-body" id="prf" autocomplete="off">
      <label class="field"><span>Название *</span><input name="name" maxlength="100" required value="${esc(pr.name)}" placeholder="Напр.: Новогодняя распродажа" ${lock}></label>
      <div class="row-checks">
        <label class="field"><span>Начало *</span><input name="starts_on" type="date" required value="${esc(pr.starts_on)}" ${lock}></label>
        <label class="field"><span>Окончание *</span><input name="ends_on" type="date" required value="${esc(pr.ends_on)}" ${lock}></label>
        <label class="field"><span>Скидка от РРЦ, %</span><input name="discount_pct" type="number" min="0.1" max="99.9" step="0.1" value="${esc(pr.discount_pct)}" style="width:100px" ${lock}></label>
      </div>
      <div class="row-checks"><b>Города:</b>
        ${dicts.cities.map((c) => `<label><input type="checkbox" class="pr-city" value="${c.id}" ${pr.city_ids.includes(c.id) ? 'checked' : ''} ${lock}> ${esc(c.name)}</label>`).join('')}
        <span class="muted">ни один не отмечен — во всех</span></div>
      <div class="row-checks"><label><input type="checkbox" name="active" ${pr.active ? 'checked' : ''} ${lock}> Действует (снимите, чтобы остановить досрочно)</label></div>
      <h4 style="margin:14px 0 8px">Товары</h4>
      <div class="table-wrap" id="pr-items"></div>
      ${lock ? '' : `<div class="filters"><select id="pr-add">${opts(products.filter((p) => p.active), 'Добавить товар…')}</select></div>`}
      <p class="muted">Цена по акции — своя цена товара или РРЦ минус процент акции. Пустая цена — действует процент.</p>
      <p class="error"></p>
      ${lock ? '' : `<div class="modal-footer" style="padding:14px 0 0">
        ${id ? '<button type="button" class="btn" id="pr-del" style="color:var(--red)">🗑 Удалить</button>' : ''}
        <button type="submit" class="btn btn-primary">💾 Сохранить</button></div>`}
    </form>`);
  const renderItems = () => {
    $('#pr-items', m).innerHTML = table([
      { t: 'Товар', v: (i) => esc(i.name) }, { t: 'РРЦ', num: true, v: (i) => money(i.retail_price) },
      { t: 'Цена по акции, ₸', v: (i) => `<input class="pr-price" data-pid="${i.product_id}" type="number" min="1" value="${esc(i.sale_price)}" style="width:120px" ${lock}>` },
      { t: '', v: (i) => (lock ? '' : `<button type="button" class="link" style="color:var(--red)" data-rm="${i.product_id}">✕</button>`) },
    ], items);
    $$('.pr-price', m).forEach((el) => el.addEventListener('input', () => {
      items.find((i) => i.product_id === Number(el.dataset.pid)).sale_price = el.value.trim() ? Number(el.value) : null;
    }));
    $$('[data-rm]', m).forEach((b) => b.addEventListener('click', () => {
      items.splice(items.findIndex((i) => i.product_id === Number(b.dataset.rm)), 1);
      renderItems();
    }));
  };
  renderItems();
  $('#pr-add', m)?.addEventListener('change', (e) => {
    const p = products.find((x) => x.id === Number(e.target.value));
    if (p && !items.some((i) => i.product_id === p.id)) items.push({ product_id: p.id, name: p.name, retail_price: p.retail_price, sale_price: null });
    e.target.value = '';
    renderItems();
  });
  const done = (msg) => { toast(msg, 'success'); closeModal(); if (location.hash === '#promotions') route(); };
  onSubmit($('#prf', m), async (d) => {
    if (!items.length) throw new Error('Добавьте хотя бы один товар');
    await api(id ? '/promotions/' + id : '/promotions', {
      name: d.name.trim(), starts_on: d.starts_on, ends_on: d.ends_on,
      discount_pct: d.discount_pct.trim() ? Number(d.discount_pct) : null,
      city_ids: $$('.pr-city', m).filter((x) => x.checked).map((x) => Number(x.value)), active: d.active === 'on',
      items: items.map((i) => ({ product_id: i.product_id, sale_price: i.sale_price ?? null })),
    });
    done('Акция сохранена');
  });
  $('#pr-del', m)?.addEventListener('click', async (e) => {
    const b = e.currentTarget;
    if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Удалить?'; return; }
    await api(`/promotions/${id}/delete`, {});
    done('Акция удалена');
  });
}

// ================= Сайт: страницы, вопросы-ответы, тексты категорий =================
let siteKind = 'general';
const PAGE_FIELDS = [
  ['title', 'Заголовок', ''], ['title_kk', 'Тақырып (каз.)', ''], ['slug', 'Адрес страницы', 'o-nas'], ['sort_order', 'Порядок в подвале', '100', 'num'],
  ['published', 'Опубликована', '', 'check'], ['in_footer', 'Ссылка в подвале сайта', '', 'check'],
  ['body', 'Текст', '', 'big'], ['body_kk', 'Мәтін (каз.)', '', 'big'],
  ['seo_title', 'SEO: заголовок для поиска', 'по умолчанию — заголовок'], ['seo_title_kk', 'SEO: заголовок (каз.)', ''],
  ['seo_description', 'SEO: описание для поиска', 'по умолчанию — первый абзац', 'area'], ['seo_description_kk', 'SEO: описание (каз.)', '', 'area'],
];
const FAQ_FIELDS = [
  ['page_id', 'Где показывать', '', 'page'], ['sort_order', 'Порядок', '100', 'num'], ['published', 'Показывать', '', 'check'],
  ['question', 'Вопрос', '', 'wide'], ['answer', 'Ответ', '', 'area'], ['question_kk', 'Сұрақ (каз.)', '', 'wide'], ['answer_kk', 'Жауап (каз.)', '', 'area'],
];
const CAT_FIELDS = [['name_kk', 'Атауы (каз.)', ''], ['intro', 'Текст над товарами', '', 'area'], ['intro_kk', 'Мәтін (каз.)', '', 'area']];
const SLIDE_FIELDS = [
  ['title', 'Заголовок *', 'Новая коллекция стульев'], ['title_kk', 'Тақырып (каз.)', ''],
  ['text', 'Текст', '1–2 предложения под заголовком', 'area'], ['text_kk', 'Мәтін (каз.)', '', 'area'],
  ['button_text', 'Надпись на кнопке', 'Смотреть'], ['button_text_kk', 'Батырма (каз.)', 'Қарау'],
  ['link', 'Ссылка кнопки', '/catalog/stulya/ или https://…'], ['sort_order', 'Порядок', '0', 'num'], ['published', 'Показывать на сайте', '', 'check'],
];
const SITE_TABS = [['general', 'Общие'], ['slides', 'Слайдер'], ['pages', 'Страницы'], ['faq', 'Вопросы и ответы'], ['categories', 'Тексты категорий']];
// Фото или видео слайда: превью и загрузка (файл уходит сразу, остальные поля — кнопкой «Сохранить»)
const slideMedia = (r) => `<div class="slide-media-box">
  <div class="slide-preview">${r.media_type === 'video' ? `<video src="${esc(r.media_url)}" muted loop autoplay playsinline></video>`
    : r.media_type === 'image' ? `<img src="${esc(r.media_url)}" alt="">` : '<span class="muted">Нет фото или видео — будет чёрный фон</span>'}</div>
  <div class="filters" style="margin:0">
    <label class="btn btn-sm">⬆ ${r.media_url ? 'Заменить' : 'Загрузить'} фото или видео
      <input type="file" hidden data-media="${r.id}" accept="image/jpeg,image/png,image/webp,video/mp4,video/webm"></label>
    ${r.media_url ? `<button type="button" class="btn btn-sm" data-media-del="${r.id}">✕ Убрать</button>` : ''}
    <span class="muted">Фото JPG/PNG/WebP до 10 МБ (лучше горизонтальное, от 1920 px). Видео MP4/WebM до 50 МБ, 10–30 секунд, без звука.</span>
  </div></div>`;

// Общие настройки сайта: заглушка «технические работы» и Google Tag Manager
async function pageSiteGeneral() {
  const s = await api('/site-settings');
  main.innerHTML = `
    <div class="header"><h1>🌐 Сайт</h1>
      <div class="header-right"><a class="btn btn-sm" href="/" target="_blank" rel="noopener">Открыть сайт ↗</a>
        <div class="tabs">${SITE_TABS.map(([k, t]) => `<button class="tab ${k === siteKind ? 'active' : ''}" data-skind="${k}">${t}</button>`).join('')}</div></div></div>
    <form id="sname" class="site-card" autocomplete="off">
      <h3>🏷 Название компании</h3>
      <label class="field"><span>Название</span>
        <input name="site_name" maxlength="60" value="${esc(s.site_name ?? '')}" placeholder="Напр.: Stoly Sklad"></label>
      <p class="muted">Показывается в шапке и подвале сайта, в заголовках вкладок, в разметке для Google и на странице техработ, а также в этой программе. Пусто — возьмётся значение из настроек сервера (.env).</p>
      <p class="error"></p>
      <button type="submit" class="btn btn-primary btn-sm">💾 Сохранить</button>
    </form>
    <form id="pcity" class="site-card" autocomplete="off">
      <h3>🏷 Цены на сайте</h3>
      <label class="field"><span>Показывать цены города</span>
        <select name="price_city_id">${opts(dicts.cities, 'Базовые цены товаров')}</select></label>
      <p class="muted">Все страницы сайта покажут РРЦ этого города, а у товаров с включённой «Акцией» — цену со скидкой и зачёркнутую РРЦ.
        Цены городов задаются в карточке товара, вкладка «Цены по городам». Если цены города у товара нет — показывается базовая.</p>
      <p class="error"></p>
      <button type="submit" class="btn btn-primary btn-sm">💾 Сохранить</button>
    </form>
    <div class="site-card">
      <h3>🚧 Заглушка сайта ${s.maintenance ? badgeOf('Включена', 'red') : badgeOf('Выключена', 'gray')}</h3>
      <div class="perm-checks"><label><input type="checkbox" id="maint" ${s.maintenance ? 'checked' : ''}> <b>Показывать «Ведутся технические работы»</b>
        <span class="muted">все страницы сайта покажут извинение и телефоны салонов. Поисковики поймут, что это временно (код 503). CRM работает как обычно.</span></label></div>
    </div>
    <form id="gtm" class="site-card" autocomplete="off">
      <h3>📈 Аналитика — Google Tag Manager</h3>
      <label class="field"><span>ID контейнера ${s.gtm_id ? `(подключён: <code>${esc(s.gtm_id)}</code>)` : ''}</span>
        <textarea name="gtm_id" rows="3" placeholder="GTM-XXXXXXX — или вставьте весь код установки из Google Tag Manager">${esc(s.gtm_id ?? '')}</textarea></label>
      <p class="muted">Можно вставить только ID (виден в GTM вверху, рядом с названием контейнера) или весь код, который GTM показывает при установке, — программа сама возьмёт из него ID
        и поставит оба фрагмента (в &lt;head&gt; и после &lt;body&gt;) на все страницы. Google Analytics, Яндекс Метрику и пиксели подключайте уже внутри GTM. Пустое поле — GTM отключён.</p>
      <p class="error"></p>
      <button type="submit" class="btn btn-primary btn-sm">💾 Сохранить</button>
    </form>`;
  $$('[data-skind]').forEach((b) => b.addEventListener('click', () => { siteKind = b.dataset.skind; pageSite().catch((x) => showError(x)); }));
  $('#sname').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api('/site-settings', { site_name: f.site_name.value.trim() || null });
      me = await api('/me'); applyBrandCrm(); toast('Сохранено', 'success'); await pageSiteGeneral();
    } catch (x) { showError(x, $('.error', f)); }
  });
  $('#pcity').price_city_id.value = s.price_city_id ?? '';
  $('#pcity').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api('/site-settings', { price_city_id: f.price_city_id.value ? Number(f.price_city_id.value) : null });
      toast('Сохранено', 'success'); await pageSiteGeneral();
    } catch (x) { showError(x, $('.error', f)); }
  });
  $('#maint').addEventListener('change', async (e) => {
    const on = e.target.checked;
    if (on && !confirm('Включить заглушку? Покупатели не увидят сайт, пока вы её не выключите.')) { e.target.checked = false; return; }
    try { await api('/site-settings', { maintenance: on }); toast(on ? 'Заглушка включена' : 'Сайт снова открыт', 'success'); await pageSiteGeneral(); } catch (x) { e.target.checked = !on; showError(x); }
  });
  $('#gtm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try { await api('/site-settings', { gtm_id: f.gtm_id.value.trim() || null }); toast('Сохранено', 'success'); await pageSiteGeneral(); } catch (x) { showError(x, $('.error', f)); }
  });
}

async function pageSite() {
  if (siteKind === 'general') return pageSiteGeneral();
  const rows = await api('/site-info/' + siteKind);
  if (siteKind === 'faq') sitePages = await api('/site-info/pages');
  const reload = () => pageSite();
  const pageName = (id) => (id ? `Страница «${esc(sitePages.find((pg) => pg.id === id)?.title ?? '?')}»` : 'Общие');
  const [cards, bind] = siteKind === 'slides'
    ? contentCards('slides', rows, SLIDE_FIELDS, {
      head: (r) => `${esc(r.title)} ${r.published ? '' : badgeOf('Скрыт', 'gray')} ${r.media_type === 'video' ? badgeOf('Видео', 'blue') : ''}`,
      extra: slideMedia, canDelete: () => true,
    }, reload)
    : siteKind === 'pages'
    ? contentCards('pages', rows, PAGE_FIELDS, {
      head: (r) => `${esc(r.title)} <a class="muted" href="/${esc(r.slug)}/" target="_blank" rel="noopener">/${esc(r.slug)}/ ↗</a>
        ${r.system ? badgeOf('На неё ссылается сайт: адрес не меняется', 'blue') : ''} ${r.published ? '' : badgeOf('Скрыта', 'gray')}`,
      locked: (r, k) => r.system && ['slug', 'published'].includes(k),
      canDelete: (r) => !r.system,
    }, reload)
    : siteKind === 'faq'
      ? contentCards('faq', rows, FAQ_FIELDS, {
        head: (r) => `${pageName(r.page_id)} ${r.published ? '' : badgeOf('Скрыт', 'gray')}`, canDelete: () => true,
      }, reload)
      : contentCards('categories', rows, CAT_FIELDS, { head: (r) => esc(r.name) }, reload);
  const help = {
    slides: `Слайды показываются на главной вместо первого экрана, по порядку, смена раз в 7 секунд. Пока нет ни одного показанного слайда — на главной обычный первый экран.
      Кнопка появится, если заполнены надпись и ссылка. Ссылка — адрес на сайте (<b>/catalog/stoly/</b>) или внешний <b>https://…</b>.
      Текст лучше короткий: на телефоне он ложится поверх фото. Пустые казахские поля заменятся русским текстом.`,
    pages: `Оформление текста: пустая строка — новый абзац; <b>## Подзаголовок</b>; строки с <b>- </b> — список; <b>**жирный**</b>;
      ссылка — <b>[текст](/delivery/)</b> или <b>[текст](https://…)</b>. {site} заменяется названием магазина. HTML не поддерживается — так безопаснее.
      Пустые казахские поля сайт заменит русским текстом. У «Доставки» списки способов и салоны подставляются сами, у «Контактов» — салоны.`,
    faq: `«Общие» вопросы видны на главной, в карточках товаров и на странице «Доставка и оплата»; вопросы страницы — только на ней.
      Сайт отдаёт их поисковикам разметкой FAQPage. Ответы про наличие и размеры товара сайт по-прежнему собирает сам.`,
    categories: 'Короткий текст над товарами категории: для покупателя и поисковиков. 1–3 предложения, без рекламных обещаний.',
  }[siteKind];
  main.innerHTML = `
    <div class="header"><h1>🌐 Сайт</h1>
      <div class="header-right"><a class="btn btn-sm" href="/" target="_blank" rel="noopener">Открыть сайт ↗</a>
        ${siteKind === 'slides' ? '<button class="btn btn-primary btn-sm" id="s-new">➕ Новый слайд</button>' : ''}
        ${siteKind === 'pages' ? '<button class="btn btn-primary btn-sm" id="s-new">➕ Новая страница</button>' : ''}
        ${siteKind === 'faq' ? '<button class="btn btn-primary btn-sm" id="s-new">➕ Новый вопрос</button>' : ''}
        <div class="tabs">${SITE_TABS.map(([k, t]) => `<button class="tab ${k === siteKind ? 'active' : ''}" data-skind="${k}">${t}</button>`).join('')}</div></div></div>
    <div class="site-card muted">${help}</div>
    ${cards || '<p class="empty">Пока пусто</p>'}`;
  bind();
  $$('[data-skind]').forEach((b) => b.addEventListener('click', () => { siteKind = b.dataset.skind; pageSite().catch((x) => showError(x)); }));
  // Загрузка фото/видео слайда — сразу после выбора файла
  $$('[data-media]').forEach((inp) => inp.addEventListener('change', async () => {
    const f = inp.files[0];
    if (!f) return;
    const label = inp.closest('label');
    label.classList.add('loading');
    label.firstChild.textContent = '⏳ Загрузка… ';
    try {
      const fd = new FormData();
      fd.append('file', f);
      await api(`/slides/${inp.dataset.media}/media`, fd);
      toast('Файл загружен. Сайт обновится в течение 30 секунд', 'success');
      await reload();
    } catch (x) { showError(x); await reload(); }
  }));
  $$('[data-media-del]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/slides/${b.dataset.mediaDel}/media/delete`, {}); toast('Файл убран', 'success'); await reload(); } catch (x) { showError(x); }
  }));
  $('#s-new')?.addEventListener('click', () => (siteKind === 'slides'
    ? openAdd('Новый слайд', 'slides', SLIDE_FIELDS.filter(([k]) => k !== 'published'), reload)
    : siteKind === 'pages'
    ? openAdd('Новая страница', 'pages', [['title', 'Заголовок *', 'О компании'], ['slug', 'Адрес страницы *', 'o-kompanii'], ['body', 'Текст', '', 'big']], reload, 'title')
    : openAdd('Новый вопрос', 'faq', [['page_id', 'Где показывать', '', 'page'], ['question', 'Вопрос *', ''], ['answer', 'Ответ *', '', 'area'],
      ['question_kk', 'Сұрақ (каз.)', ''], ['answer_kk', 'Жауап (каз.)', '', 'area']], reload)));
}

start().catch((x) => showLogin(x.status === 401 ? '' : x.message));
