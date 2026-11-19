'use strict';
// Интерфейс для сотрудников. Что кому видно, решает база: менеджер получает
// только свой город и без закупа/маржи. Здесь лишь прячем лишние кнопки.

const main = document.getElementById('main');
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (v) => (v == null ? '—' : Number(v).toLocaleString('ru-RU'));
const money = (v) => (v == null ? '—' : fmt(v) + ' ₸');
const today = () => new Date().toLocaleDateString('sv-SE'); // ГГГГ-ММ-ДД по местному времени
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toLocaleDateString('sv-SE');
const STATUS = { confirmed: 'Проведён', pending_approval: 'Ждёт подтверждения', cancelled: 'Отменён' };

let me = null;
let dicts = null;
let flash = ''; // сообщение для следующей страницы
const isOwner = () => me?.role === 'owner';

async function api(path, body) {
  const res = await fetch('/api' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Ошибка ' + res.status), { status: res.status });
  return data;
}

function showError(x, el) {
  if (x.status === 401 && me) return showLogin('Сессия закончилась, войдите снова');
  el.textContent = x.message;
}

// Отправка формы: блокируем кнопку, ошибку пишем в .error внутри формы
function onSubmit(form, fn) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('.error', form);
    err.textContent = '';
    if (e.submitter) e.submitter.disabled = true;
    try { await fn(Object.fromEntries(new FormData(form)), e.submitter); } catch (x) { showError(x, err); } finally { if (e.submitter) e.submitter.disabled = false; }
  });
}

const opts = (list, empty) => (empty ? '<option value="">— выберите —</option>' : '') +
  list.map((x) => `<option value="${x.id}">${esc(x.name ?? x.full_name)}</option>`).join('');

// cols: [{ t: 'Заголовок', v: (row) => html, num: true }]
function table(cols, rows) {
  if (!rows.length) return '<p class="muted">Нет данных</p>';
  return `<div class="scroll"><table><thead><tr>${cols.map((c) => `<th class="${c.num ? 'num' : ''}">${c.t}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${cols.map((c) => `<td class="${c.num ? 'num' : ''}">${c.v(r)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

// Раскрывающаяся строка под строкой таблицы
function toggleDetails(tr, render) {
  if (tr.nextElementSibling?.classList.contains('details')) return tr.nextElementSibling.remove();
  const d = document.createElement('tr');
  d.className = 'details';
  d.innerHTML = `<td colspan="${tr.children.length}"></td>`;
  tr.after(d);
  render(d.firstElementChild);
}

// ---------- Вход ----------
function showLogin(msg = '') {
  me = null;
  $('#top').hidden = true;
  main.innerHTML = `<form class="card login" id="f"><h1>Вход</h1>
    <div class="row"><label style="flex:1">Логин <input name="login" autocomplete="username" required autofocus></label></div>
    <div class="row"><label style="flex:1">Пароль <input name="password" type="password" autocomplete="current-password" required></label></div>
    <p class="error">${esc(msg)}</p><button type="submit">Войти</button></form>`;
  onSubmit($('#f'), async (d) => { await api('/login', d); await start(); });
}

$('#logout').addEventListener('click', async () => { await api('/logout', {}).catch(() => {}); showLogin(); });

async function start() {
  me = await api('/me');
  dicts = await api('/dicts');
  $('#top').hidden = false;
  $('#who').textContent = `${me.full_name} · ${isOwner() ? 'руководитель' : 'менеджер, ' + me.city}`;
  route();
}

// ---------- Страницы ----------
const PAGES = {
  orders: { title: 'Продажи', render: pageOrders },
  new: { title: 'Новая продажа', render: pageNewOrder },
  stock: { title: 'Остатки', render: pageStock },
  reports: { title: 'Отчёты', render: pageReports },
  users: { title: 'Сотрудники', render: pageUsers, owner: true },
};

function route() {
  if (!me) return;
  let key = location.hash.slice(1);
  if (!PAGES[key] || (PAGES[key].owner && !isOwner())) key = 'orders';
  $('#nav').innerHTML = Object.entries(PAGES).filter(([, p]) => !p.owner || isOwner())
    .map(([k, p]) => `<a href="#${k}" class="${k === key ? 'on' : ''}">${p.title}</a>`).join('');
  main.innerHTML = '<p class="muted">Загрузка…</p>';
  PAGES[key].render().catch((x) => showError(x, main));
}
window.addEventListener('hashchange', route);

const cityTitle = () => (isOwner() ? '' : ' · ' + esc(me.city));

// ---------- Продажи ----------
async function pageOrders(from = daysAgo(30), to = today()) {
  const rows = await api(`/orders?from=${from}&to=${to}`);
  const done = rows.filter((r) => r.status !== 'cancelled');
  const notice = flash; flash = '';
  main.innerHTML = `<h1>Продажи${cityTitle()}</h1>
    ${notice ? `<p class="notice">${esc(notice)}</p>` : ''}
    <form class="row" id="flt">
      <label>С <input type="date" name="from" value="${from}"></label>
      <label>По <input type="date" name="to" value="${to}"></label>
      <button type="submit">Показать</button><span class="error"></span>
    </form>
    <p class="muted">Заказов: ${done.length} · сумма ${money(done.reduce((s, r) => s + Number(r.total), 0))}.
      Заказы, ждущие подтверждения скидки, показываются всегда. Нажмите на заказ, чтобы увидеть товары.</p>
    ${rows.length ? `<div class="scroll"><table><thead><tr>
      <th>№</th><th>Дата</th><th>Город</th><th>Менеджер</th><th>Клиент</th><th>Телефон</th><th>Источник</th><th>Оплата</th>
      <th class="num">Шт.</th><th class="num">Сумма</th><th class="num">Скидка</th><th>Статус</th></tr></thead>
      <tbody>${rows.map((r) => `<tr class="click" data-i="${rows.indexOf(r)}">
        <td>${r.id}</td><td>${esc(r.order_date)}</td><td>${esc(r.city)}</td><td>${esc(r.manager)}</td>
        <td>${esc([r.client_first_name, r.client_last_name].filter(Boolean).join(' '))}</td><td>${esc(r.client_phone)}</td>
        <td>${esc(r.source)}</td><td>${esc(r.payment_method)}</td>
        <td class="num">${r.items_qty}</td><td class="num">${money(r.total)}</td><td class="num">${money(r.discount_total)}</td>
        <td class="status-${r.status}">${STATUS[r.status]}</td></tr>`).join('')}</tbody></table></div>`
      : '<p class="muted">Нет заказов за период</p>'}`;

  onSubmit($('#flt'), (d) => pageOrders(d.from, d.to));
  const reload = (msg) => { flash = msg; return pageOrders(from, to); };

  main.querySelectorAll('tr.click').forEach((tr) => tr.addEventListener('click', () => toggleDetails(tr, async (td) => {
    const o = rows[tr.dataset.i];
    td.innerHTML = '<p class="muted">Загрузка…</p>';
    const items = await api(`/orders/${o.id}/items`).catch((x) => { showError(x, td); return null; });
    if (!items) return;
    td.innerHTML = table([
      { t: 'Товар', v: (i) => esc(i.product) }, { t: 'Вариант', v: (i) => esc(i.variant) }, { t: 'Артикул', v: (i) => esc(i.sku) },
      { t: 'Кол-во', num: true, v: (i) => i.qty }, { t: 'Прайс', num: true, v: (i) => money(i.list_price) },
      { t: 'Цена', num: true, v: (i) => money(i.sale_price) }, { t: 'Сумма', num: true, v: (i) => money(i.revenue) },
      ...(isOwner() ? [{ t: 'Закуп', num: true, v: (i) => money(i.unit_cost) }, { t: 'Маржа', num: true, v: (i) => money(i.margin) }] : []),
    ], items) +
      (o.comment ? `<p>Комментарий: ${esc(o.comment)}</p>` : '') +
      (o.cancel_reason ? `<p>Причина отмены: ${esc(o.cancel_reason)}</p>` : '') +
      (o.status === 'cancelled' ? '' : `<form class="row" style="margin-top:12px">
        <label>Причина отмены <input name="reason" size="30"></label>
        <button type="submit" value="cancel" class="danger">Отменить заказ</button>
        ${o.status === 'pending_approval' && isOwner() ? '<button type="submit" value="approve">Подтвердить скидку</button>' : ''}
        <span class="error"></span></form>`);
    const form = $('form', td);
    if (form) onSubmit(form, async (d, btn) => {
      if (btn?.value === 'approve') { await api(`/orders/${o.id}/approve`, {}); return reload(`Скидка в заказе №${o.id} подтверждена`); }
      if (!d.reason.trim()) throw new Error('Укажите причину отмены');
      await api(`/orders/${o.id}/cancel`, { reason: d.reason });
      return reload(`Заказ №${o.id} отменён, товар вернулся на остаток`);
    });
  })));
}

// ---------- Новая продажа ----------
async function pageNewOrder() {
  main.innerHTML = `<h1>Новая продажа${cityTitle()}</h1>
    <form class="card" id="f">
      ${isOwner() ? `<div class="row">
        <label>Город <select name="city_id" id="city">${opts(dicts.cities)}</select></label>
        <label>Менеджер <select name="manager_id" id="mgr"></select></label></div>` : ''}
      <div class="row">
        <label>Телефон клиента <input name="phone" required placeholder="+7 701 123 45 67"></label>
        <label>Имя <input name="first_name" required></label>
        <label>Фамилия <input name="last_name"></label>
      </div>
      <div class="row">
        <label>Откуда пришёл <select name="source_id" required>${opts(dicts.sources, true)}</select></label>
        <label>Оплата <select name="payment_method_id" required>${opts(dicts.payment_methods, true)}</select></label>
        <label>Дата <input type="date" name="order_date" value="${today()}" max="${today()}"></label>
      </div>
      <h2>Товары</h2>
      <div class="scroll"><table><thead><tr><th>Товар (в наличии в городе)</th><th class="num">Кол-во</th>
        <th class="num">Цена за шт.</th><th class="num">Сумма</th><th></th></tr></thead><tbody id="items"></tbody></table></div>
      <p><button type="button" class="secondary" id="add">+ Ещё товар</button></p>
      <div class="row"><label style="flex:1">Комментарий <textarea name="comment" rows="2"></textarea></label></div>
      <p><b>Итого: <span id="total">0 ₸</span></b></p>
      <p class="error"></p>
      <button type="submit">Оформить продажу</button>
    </form>`;

  const tbody = $('#items');
  let stock = [];

  const recalc = () => {
    let total = 0;
    for (const tr of tbody.rows) {
      const sum = Number($('.q', tr).value) * Number($('.p', tr).value);
      $('.sum', tr).textContent = money(sum);
      total += sum;
    }
    $('#total').textContent = money(total);
  };

  const addRow = () => {
    const tr = tbody.insertRow();
    tr.innerHTML = `<td><select class="v" required>${opts(stock.map((s) => ({
        id: s.variant_id, name: `${s.product} — ${s.variant} · ${s.qty} шт. · ${money(s.retail_price)}` })), true)}</select></td>
      <td class="num"><input class="q" type="number" min="1" value="1" required style="width:70px"></td>
      <td class="num"><input class="p" type="number" min="1" required style="width:120px"></td>
      <td class="num sum"></td><td><button type="button" class="link rm">убрать</button></td>`;
    $('.v', tr).addEventListener('change', () => {
      const s = stock.find((x) => x.variant_id === Number($('.v', tr).value));
      $('.p', tr).value = s ? Number(s.retail_price) : '';
      $('.q', tr).max = s ? s.qty : '';
      recalc();
    });
    $('.rm', tr).addEventListener('click', () => { tr.remove(); recalc(); });
    tr.addEventListener('input', recalc);
  };

  const loadCity = async () => {
    const cityId = isOwner() ? $('#city').value : me.city_id;
    if (isOwner()) {
      $('#mgr').innerHTML = '<option value="">Я (руководитель)</option>' +
        opts(dicts.users.filter((u) => u.role === 'manager' && String(u.city_id) === cityId));
    }
    stock = await api('/stock/' + cityId);
    tbody.innerHTML = '';
    addRow();
    recalc();
  };

  $('#add').addEventListener('click', addRow);
  if (isOwner()) $('#city').addEventListener('change', () => loadCity().catch((x) => showError(x, $('#f .error'))));
  await loadCity();

  onSubmit($('#f'), async (d) => {
    const items = [...tbody.rows].map((tr) => ({
      variant_id: Number($('.v', tr).value), qty: Number($('.q', tr).value), sale_price: Number($('.p', tr).value),
    }));
    if (!items.length) throw new Error('Добавьте хотя бы один товар');
    const body = {
      phone: d.phone, first_name: d.first_name, last_name: d.last_name, comment: d.comment, order_date: d.order_date,
      source_id: Number(d.source_id), payment_method_id: Number(d.payment_method_id), items,
    };
    if (isOwner()) {
      body.city_id = Number(d.city_id);
      if (d.manager_id) body.manager_id = Number(d.manager_id);
    }
    const { id } = await api('/orders', body);
    flash = `Заказ №${id} оформлен`;
    location.hash = '#orders';
  });
}

// ---------- Остатки ----------
async function pageStock() {
  const rows = await api('/stock');
  const cell = (q) => (q > 0 ? q : `<span class="zero">${q ?? 0}</span>`);
  main.innerHTML = `<h1>Остатки по городам</h1>` + table([
    { t: 'Товар', v: (r) => esc(r.product) }, { t: 'Вариант', v: (r) => esc(r.variant) }, { t: 'Артикул', v: (r) => esc(r.sku) },
    ...dicts.cities.map((c) => ({ t: esc(c.name), num: true, v: (r) => cell(r.by_city[c.name]) })),
    { t: 'Всего', num: true, v: (r) => `<b>${r.total}</b>` },
  ], rows);
}

// ---------- Отчёты ----------
async function pageReports(month = today().slice(0, 7)) {
  const r = await api(`/reports?month=${month}-01`);
  const margin = isOwner() ? [{ t: 'Маржа', num: true, v: (x) => money(x.margin) }] : [];
  const revenue = { t: 'Выручка', num: true, v: (x) => money(x.revenue) };
  const orders = { t: 'Заказов', num: true, v: (x) => x.orders };
  const city = { t: 'Город', v: (x) => esc(x.city) };
  main.innerHTML = `<h1>Отчёты${cityTitle()}</h1>
    <form class="row" id="flt"><label>Месяц <input type="month" name="month" value="${month}"></label>
      <button type="submit">Показать</button><span class="error"></span></form>
    <p class="muted">Отменённые заказы не учитываются.</p>
    <h2>По городам</h2>${table([city, orders, { t: 'Продано, шт.', num: true, v: (x) => x.sold_qty }, revenue, ...margin,
      ...(isOwner() ? [{ t: 'Маржа, %', num: true, v: (x) => fmt(x.margin_pct) }] : [])], r.summary)}
    <h2>По менеджерам</h2>${table([{ t: 'Менеджер', v: (x) => esc(x.manager) }, city, orders, revenue, ...margin], r.managers)}
    <h2>Откуда пришли клиенты</h2>${table([{ t: 'Источник', v: (x) => esc(x.source) }, city, orders, revenue], r.sources)}
    <h2>Лучшие товары</h2>${table([{ t: 'Товар', v: (x) => esc(x.product) }, { t: 'Вариант', v: (x) => esc(x.variant) },
      { t: 'Продано, шт.', num: true, v: (x) => x.sold_qty }, revenue, ...margin], r.top)}`;
  onSubmit($('#flt'), (d) => pageReports(d.month));
}

// ---------- Сотрудники (руководитель) ----------
async function pageUsers() {
  const rows = await api('/users');
  const notice = flash; flash = '';
  const reload = async (msg) => { flash = msg; dicts = await api('/dicts'); return pageUsers(); };
  main.innerHTML = `<h1>Сотрудники</h1>
    ${notice ? `<p class="notice">${esc(notice)}</p>` : ''}<p class="error" id="uerr"></p>
    ${table([
      { t: 'Имя', v: (u) => esc(u.full_name) }, { t: 'Роль', v: (u) => (u.role === 'owner' ? 'Руководитель' : 'Менеджер') },
      { t: 'Город', v: (u) => esc(u.city ?? 'все') }, { t: 'Телефон', v: (u) => esc(u.phone) },
      { t: 'Логин', v: (u) => (u.login ? esc(u.login) : '<span class="muted">нет входа</span>') },
      { t: 'Статус', v: (u) => (u.active ? 'Работает' : '<span class="muted">Отключён</span>') },
      { t: '', v: (u) => `<button class="link" data-pw="${u.id}">${u.login ? 'Сменить пароль' : 'Дать доступ'}</button> &nbsp;
          <button class="link" data-active="${u.id}">${u.active ? 'Отключить' : 'Включить'}</button>` },
    ], rows)}
    <h2>Добавить сотрудника</h2>
    <form class="card" id="add">
      <div class="row">
        <label>Имя <input name="full_name" required></label>
        <label>Телефон <input name="phone"></label>
        <label>Роль <select name="role"><option value="manager">Менеджер</option><option value="owner">Руководитель</option></select></label>
        <label>Город (для менеджера) <select name="city_id">${opts(dicts.cities)}</select></label>
      </div>
      <div class="row">
        <label>Логин <input name="login" required autocomplete="off"></label>
        <label>Пароль (от 8 символов) <input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
        <button type="submit">Добавить</button>
      </div>
      <p class="error"></p>
    </form>`;

  onSubmit($('#add'), async (d) => {
    await api('/users', { ...d, city_id: Number(d.city_id) });
    await reload(`Сотрудник ${d.full_name} добавлен, логин: ${d.login.trim().toLowerCase()}`);
  });

  main.querySelectorAll('[data-active]').forEach((b) => b.addEventListener('click', async () => {
    const u = rows.find((x) => x.id === Number(b.dataset.active));
    try {
      await api(`/users/${u.id}/active`, { active: !u.active });
      await reload(`${u.full_name}: ${u.active ? 'доступ отключён' : 'доступ включён'}`);
    } catch (x) { showError(x, $('#uerr')); }
  }));

  main.querySelectorAll('[data-pw]').forEach((b) => b.addEventListener('click', () => toggleDetails(b.closest('tr'), (td) => {
    const u = rows.find((x) => x.id === Number(b.dataset.pw));
    td.innerHTML = `<form class="row">
      <label>Логин <input name="login" required value="${esc(u.login ?? '')}" autocomplete="off"></label>
      <label>Новый пароль <input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
      <button type="submit">Сохранить</button><span class="error"></span></form>`;
    onSubmit($('form', td), async (d) => {
      await api(`/users/${u.id}/login`, d);
      await reload(`${u.full_name}: логин и пароль сохранены`);
    });
  })));
}

start().catch((x) => showLogin(x.status === 401 ? '' : x.message));
