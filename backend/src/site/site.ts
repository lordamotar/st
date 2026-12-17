// Публичный сайт: страницы собираются на сервере из базы (v_catalog*, v_site_*),
// поисковики и ИИ-ассистенты получают готовый HTML с разметкой schema.org.
// Адреса: /, /catalog/, /catalog/<категория>/, /catalog/<категория>/<товар>/, /<город>/, /<город>/<категория>/,
// /delivery/, /contacts/, /privacy/; казахская версия — те же адреса с /kk в начале.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withUser } from '../db.ts';
import { notifyLead } from '../security.ts';
import { T, type Lang } from './i18n.ts';

// Пустое значение в .env = значение по умолчанию
const SITE_URL = (process.env.SITE_URL || `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/$/, '');
const ENV_NAME = process.env.SITE_NAME || 'Stoly Sklad';
// Действующее название: из настроек CRM (site_settings.site_name), иначе из .env, иначе запасное.
// Обновляется в data() на каждый рендер; меняется редко и одинаково для всех, поэтому гонок нет.
let BRAND = ENV_NAME;
const SOCIAL = (process.env.SITE_SOCIAL ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const { YANDEX_METRIKA_ID, GA4_ID } = process.env;

// Версия файла в адресе: браузер кэширует надолго, после правки берёт новый файл
const ASSETS = fileURLToPath(new URL('../../site', import.meta.url));
const ver = (f: string) => createHash('md5').update(readFileSync(`${ASSETS}/${f}`)).digest('hex').slice(0, 8);
const CSS = `/assets/site.css?v=${ver('site.css')}`;
const JS = `/assets/site.js?v=${ver('site.js')}`;
// Картинки в /assets кэшируются браузером надолго: метка версии меняется вместе с файлом
const LOGO = `/assets/logo.png?v=${ver('logo.png')}`;
const ICON = `/assets/icon.png?v=${ver('icon.png')}`;

// ---------- Данные ----------
type Row = Record<string, any>;
type Data = { cities: Row[]; cats: Row[]; products: Row[]; refs: Row[]; pages: Row[]; faq: Row[]; reviews: Row[]; slides: Row[]; settings: Row };

// Каталог маленький и меняется редко: держим в памяти 30 секунд, чтобы не ходить в базу на каждый запрос
let cache: { at: number; data: Data } | null = null;
// Невидимые символы попадают в адрес при копировании из 2ГИС — убираем, чтобы их не было в разметке и картах
const cleanText = (v: string | null) => v?.replace(/[\u200B-\u200D\uFEFF]/g, '').trim() || null;
const applyBrand = (d: Data) => { BRAND = (d.settings?.site_name || '').trim() || ENV_NAME; };
async function data(): Promise<Data> {
  if (cache && Date.now() - cache.at < 30_000) { applyBrand(cache.data); return cache.data; }
  const d = await withUser(null, async (c) => ({
    cities: (await c.query('SELECT * FROM v_site_cities ORDER BY id')).rows
      .map((x) => ({ ...x, address: cleanText(x.address), address_kk: cleanText(x.address_kk) })),
    cats: (await c.query('SELECT * FROM v_catalog_categories ORDER BY sort_order, name')).rows,
    products: (await c.query('SELECT * FROM v_catalog ORDER BY category_sort, sort_order, name')).rows,
    refs: (await c.query('SELECT * FROM v_site_refs ORDER BY kind, id')).rows,
    pages: (await c.query('SELECT * FROM v_site_pages ORDER BY sort_order, id')).rows,
    faq: (await c.query('SELECT * FROM v_site_faq ORDER BY sort_order, id')).rows,
    reviews: (await c.query('SELECT * FROM v_site_reviews ORDER BY created_at DESC, id DESC')).rows,
    slides: (await c.query('SELECT * FROM v_site_slides ORDER BY sort_order, id')).rows,
    settings: (await c.query('SELECT * FROM v_site_settings')).rows[0] ?? {},
  }));
  cache = { at: Date.now(), data: d };
  applyBrand(d);
  return d;
}
// Заглушку и GTM включают из CRM — сайт должен увидеть это сразу, а не через 30 секунд
export const resetSiteCache = () => { cache = null; };

// ---------- Помощники ----------
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const money = (n: number | string) => `${Number(n).toLocaleString('ru-RU')}\u00a0₸`;
const pre = (l: Lang) => (l === 'kk' ? '/kk' : '');
const loc = (l: Lang, ru: string, kk?: string | null) => (l === 'kk' && kk ? kk : ru);
const cityName = (c: Row, l: Lang) => loc(l, c.name, c.name_kk);
const cityIn = (c: Row, l: Lang) => (l === 'kk' ? c.name_kk_in : c.name_in);
const catName = (c: Row, l: Lang) => loc(l, c.name, c.name_kk);
const prodName = (p: Row, l: Lang) => loc(l, p.name, p.name_kk);
const phoneHref = (p: string) => `tel:+${p}`;
const phoneText = (p: string) => `+7 (${p.slice(1, 4)}) ${p.slice(4, 7)}-${p.slice(7, 9)}-${p.slice(9)}`;
const waHref = (p: string, text = '') => `https://wa.me/${p}${text ? '?text=' + encodeURIComponent(text) : ''}`;
// «Алматы, Астане и Семее» / «Алматы, Астана және Семей»
const joinList = (items: string[], l: Lang) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${l === 'kk' ? 'және' : 'и'} ${items.at(-1)}`;
const priceText = (p: Row, l: Lang) => {
  if (Number(p.price_from) === Number(p.price_to)) return money(p.price_from);
  return l === 'kk' ? `${money(p.price_from)} ${T.kk.priceFrom}` : `${T.ru.priceFrom} ${money(p.price_from)}`;
};
// Предзаказ: «всегда» — весь товар; «нет в наличии» — цвет (или товар), которого нет ни в одном салоне
const isPre = (p: Row, cityIds: number[]) => p.preorder === 'always' || (p.preorder === 'no_stock' && !cityIds.length);
const preText = (p: Row, l: Lang) => {
  const date = p.preorder_date
    ? new Date(`${p.preorder_date}T00:00`).toLocaleDateString(l === 'kk' ? 'kk-KZ' : 'ru-RU', { day: 'numeric', month: 'long' }) : '';
  const note = loc(l, p.preorder_note ?? '', p.preorder_note_kk);
  return `${T[l].preorder}${date ? `, ${T[l].arrives} ~${date}` : ''}${note ? `. ${note}` : ''}`;
};
const abs = (path: string) => (path.startsWith('http') ? path : SITE_URL + path);

const U = {
  home: (l: Lang) => `${pre(l)}/`,
  catalog: (l: Lang) => `${pre(l)}/catalog/`,
  cat: (l: Lang, slug: string) => `${pre(l)}/catalog/${slug}/`,
  product: (l: Lang, p: Row) => `${pre(l)}/catalog/${p.category_slug}/${p.slug}/`,
  city: (l: Lang, slug: string) => `${pre(l)}/${slug}/`,
  cityCat: (l: Lang, city: string, cat: string) => `${pre(l)}/${city}/${cat}/`,
  delivery: (l: Lang) => `${pre(l)}/delivery/`,
  contacts: (l: Lang) => `${pre(l)}/contacts/`,
  privacy: (l: Lang) => `${pre(l)}/privacy/`,
  page: (l: Lang, slug: string) => `${pre(l)}/${slug}/`,
  thanks: (l: Lang) => `${pre(l)}/thanks/`,
};

// ---------- Разметка schema.org ----------
const ORG_ID = `${SITE_URL}/#org`;
function orgLd(d: Data) {
  const phones = d.cities.filter((c) => c.phone);
  return {
    '@type': 'Organization', '@id': ORG_ID, name: BRAND, url: `${SITE_URL}/`,
    ...(process.env.SITE_LOGO ? { logo: abs(process.env.SITE_LOGO) } : {}),
    ...(SOCIAL.length ? { sameAs: SOCIAL } : {}),
    ...(phones.length ? {
      contactPoint: phones.map((c) => ({
        '@type': 'ContactPoint', telephone: `+${c.phone}`, contactType: 'sales',
        areaServed: 'KZ', availableLanguage: ['ru', 'kk'], name: c.name,
      })),
    } : {}),
  };
}
function storeLd(c: Row, l: Lang) {
  return {
    '@type': 'FurnitureStore', '@id': `${SITE_URL}/${c.slug}/#store`,
    name: `${BRAND} — ${cityName(c, l)}`, url: abs(U.city(l, c.slug)), parentOrganization: { '@id': ORG_ID },
    address: {
      '@type': 'PostalAddress', addressLocality: cityName(c, l), addressCountry: 'KZ',
      ...(c.address ? { streetAddress: loc(l, c.address, c.address_kk) } : {}),
    },
    ...(c.phone ? { telephone: `+${c.phone}` } : {}),
    ...(c.opening_hours ? { openingHours: c.opening_hours } : {}),
    ...(c.lat && c.lng ? { geo: { '@type': 'GeoCoordinates', latitude: Number(c.lat), longitude: Number(c.lng) } } : {}),
    ...(c.map_url ? { hasMap: c.map_url } : {}),
    currenciesAccepted: 'KZT',
  };
}
const crumbsLd = (items: [string, string][]) => ({
  '@type': 'BreadcrumbList',
  itemListElement: items.map(([name, url], i) => ({ '@type': 'ListItem', position: i + 1, name, item: abs(url) })),
});
const faqLd = (qa: [string, string][]) => ({
  '@type': 'FAQPage',
  mainEntity: qa.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })),
});
const listLd = (products: Row[], l: Lang) => ({
  '@type': 'ItemList',
  itemListElement: products.map((p, i) => ({ '@type': 'ListItem', position: i + 1, url: abs(U.product(l, p)), name: prodName(p, l) })),
});

// ---------- Общие куски страницы ----------
type Page = {
  lang: Lang; path: string; title: string; desc: string; body: string; d: Data;
  ld?: object[]; noindex?: boolean; image?: string | null; ogType?: string; preload?: string | null;
};

const GTM_RE = /^GTM-[A-Z0-9]{4,12}$/;
function analytics(gtm?: string | null) {
  let s = '';
  if (gtm && GTM_RE.test(gtm)) {
    s += `<script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer','${gtm}');</script>`;
  }
  if (YANDEX_METRIKA_ID) {
    s += `<script>(function(m,e,t,r,i,k,a){m[i]=m[i]||function(){(m[i].a=m[i].a||[]).push(arguments)};m[i].l=1*new Date();k=e.createElement(t),a=e.getElementsByTagName(t)[0],k.async=1,k.src=r,a.parentNode.insertBefore(k,a)})(window,document,"script","https://mc.yandex.ru/metrika/tag.js","ym");ym(${Number(YANDEX_METRIKA_ID)},"init",{clickmap:true,trackLinks:true,accurateTrackBounce:true,webvisor:true});window.YM_ID=${Number(YANDEX_METRIKA_ID)};</script>`;
  }
  if (GA4_ID && /^G-[A-Z0-9]+$/.test(GA4_ID)) {
    s += `<script async src="https://www.googletagmanager.com/gtag/js?id=${GA4_ID}"></script><script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)}gtag("js",new Date());gtag("config","${GA4_ID}");</script>`;
  }
  return s;
}

const gtmNoscript = (gtm?: string | null) => (gtm && GTM_RE.test(gtm)
  ? `<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${gtm}" height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>`
  : '');

function header(l: Lang, path: string, d: Data) {
  const t = T[l];
  const other = t.other;
  return `<div class="topbar"><div class="wrap topbar-in">
    <span>${t.ourSalons}: ${d.cities.map((c) => `<a href="${U.city(l, c.slug)}">${esc(cityName(c, l))}</a>`).join(' · ')}</span>
    <a class="lang" href="${pre(other)}${path}" hreflang="${T[other].htmlLang}" lang="${T[other].htmlLang}">${t.switchLabel}</a>
  </div></div>
  <header class="hdr"><div class="wrap hdr-in">
    <a class="logo" href="${U.home(l)}"><img src="${ICON}" alt="" width="40" height="40">${esc(BRAND)}</a>
    <nav class="nav" aria-label="${esc(t.catalog)}">
      <a href="${U.catalog(l)}">${t.catalog}</a>
      ${d.cats.map((c) => `<a href="${U.cat(l, c.slug)}" class="nav-cat">${esc(catName(c, l))}</a>`).join('')}
      <a href="${U.delivery(l)}">${esc(pageTitle(d, 'delivery', l))}</a>
      <a href="${U.contacts(l)}">${esc(pageTitle(d, 'contacts', l))}</a>
    </nav>
    <details class="cities"><summary>📍 ${t.city}</summary><div class="cities-menu">
      ${d.cities.map((c) => `<a href="${U.city(l, c.slug)}">${esc(cityName(c, l))}</a>`).join('')}</div></details>
  </div></header>`;
}

function footer(l: Lang, d: Data) {
  const t = T[l];
  return `<footer class="ftr"><div class="wrap ftr-grid">
    <div><img class="ftr-logo" src="${LOGO}" alt="${esc(BRAND)}" width="120" height="120" loading="lazy"><p class="muted">${esc(t.desc.home(joinList(d.cities.map((c) => cityName(c, l)), l)))}</p></div>
    <div><h3>${t.catalog}</h3>${d.cats.map((c) => `<a href="${U.cat(l, c.slug)}">${esc(catName(c, l))}</a>`).join('')}</div>
    <div><h3>${t.ourSalons}</h3>${d.cities.map((c) => `<a href="${U.city(l, c.slug)}">${esc(t.furnitureIn(cityIn(c, l)))}</a>`).join('')}</div>
    <div><h3>${esc(BRAND)}</h3>${d.pages.filter((pg) => pg.in_footer || pg.system).map((pg) =>
      `<a href="${U.page(l, pg.slug)}">${esc(loc(l, pg.title, pg.title_kk))}</a>`).join('')}</div>
  </div><div class="wrap ftr-bottom small">© ${new Date().getFullYear()} ${esc(BRAND)}</div></footer>`;
}

function layout(p: Page) {
  const t = T[p.lang];
  const url = abs(pre(p.lang) + p.path);
  const ld = [orgLd(p.d), ...(p.ld ?? [])];
  return `<!doctype html>
<html lang="${t.htmlLang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(p.title)}</title>
<meta name="description" content="${esc(p.desc)}">
${p.noindex ? '<meta name="robots" content="noindex, follow">' : `<link rel="canonical" href="${url}">
<link rel="alternate" hreflang="ru-KZ" href="${abs(p.path)}">
<link rel="alternate" hreflang="kk-KZ" href="${abs('/kk' + p.path)}">
<link rel="alternate" hreflang="x-default" href="${abs(p.path)}">`}
<meta property="og:type" content="${p.ogType ?? 'website'}">
<meta property="og:site_name" content="${esc(BRAND)}">
<meta property="og:title" content="${esc(p.title)}">
<meta property="og:description" content="${esc(p.desc)}">
<meta property="og:url" content="${url}">
<meta property="og:locale" content="${t.ogLocale}">
${p.image ? `<meta property="og:image" content="${esc(abs(p.image))}"><meta name="twitter:card" content="summary_large_image">` : '<meta name="twitter:card" content="summary">'}
<meta name="theme-color" content="#111111">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&display=swap">
<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png?v=${ver('apple-touch-icon.png')}">
${p.preload ? `<link rel="preload" as="image" href="${esc(p.preload)}" fetchpriority="high">` : ''}
<link rel="stylesheet" href="${CSS}">
<link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt">
<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@graph': ld }).replace(/</g, '\\u003c')}</script>
${analytics(p.d.settings.gtm_id)}
</head>
<body>
${gtmNoscript(p.d.settings.gtm_id)}
${header(p.lang, p.path, p.d)}
<main class="wrap">${p.body}</main>
${footer(p.lang, p.d)}
<script src="${JS}" defer></script>
</body>
</html>`;
}

function crumbs(items: [string, string][]) {
  return `<nav class="crumbs" aria-label="breadcrumbs">${items.map(([name, url], i) =>
    i === items.length - 1 ? `<span aria-current="page">${esc(name)}</span>` : `<a href="${url}">${esc(name)}</a>`).join('<span>/</span>')}</nav>`;
}

const pageHead = (trail: [string, string][], title: string, intro = '') =>
  `<div class="page-head">${crumbs(trail)}<h1>${esc(title)}</h1>${intro ? `<p class="lead-text">${esc(intro)}</p>` : ''}</div>`;

const placeholder = (name: string) => `<div class="ph" aria-hidden="true">${esc(name.split(/\s+/).slice(0, 2).map((w) => w[0]).join(''))}</div>`;

function card(p: Row, l: Lang, d: Data, i = 9) {
  const t = T[l];
  const cities = d.cities.filter((c) => p.city_ids.includes(c.id)).map((c) => cityName(c, l));
  const img = p.main_image
    ? `<img src="${esc(p.main_image)}" alt="${esc(loc(l, p.main_image_alt ?? p.name, p.name_kk))}" ${i < 4 ? 'fetchpriority="high"' : 'loading="lazy"'} decoding="async" width="600" height="450">`
    : placeholder(prodName(p, l));
  const preorder = isPre(p, p.city_ids);
  return `<article class="card">
    <a href="${U.product(l, p)}" class="card-img" tabindex="-1">${img}
      ${preorder ? `<span class="badge pre">🕒 ${t.preorder}</span>` : ''}<span class="card-more">${t.details}</span></a>
    <div class="card-body">
      <h3><a href="${U.product(l, p)}">${esc(prodName(p, l))}</a></h3>
      <b class="price">${p.old_price_from ? `<s class="old-price">${money(p.old_price_from)}</s> ` : ''}${priceText(p, l)}</b>
      ${preorder ? '' : `<span class="stock ${cities.length ? 'yes' : ''}">${cities.length ? `${t.inStock}: ${esc(cities.join(', '))}` : t.onOrder}</span>`}
    </div></article>`;
}
const grid = (products: Row[], l: Lang, d: Data) => `<div class="grid">${products.map((p, i) => card(p, l, d, i)).join('')}</div>`;

function leadForm(l: Lang, d: Data, opts: { city?: string; product?: Row; sku?: string; title?: string } = {}) {
  const t = T[l];
  return `<form class="lead" id="lead" method="post" action="/api/leads" novalidate>
    <h2>${esc(opts.title ?? t.leadTitle)}</h2><p class="muted">${t.leadText}</p>
    <input type="hidden" name="lang" value="${l}">
    ${opts.product ? `<input type="hidden" name="product" value="${esc(opts.product.slug)}">
      <input type="hidden" name="sku" value="${esc(opts.sku ?? '')}">` : ''}
    <div class="hp" aria-hidden="true"><label>Website <input name="website" tabindex="-1" autocomplete="off"></label></div>
    <label>${t.name} *<input name="name" required maxlength="100" autocomplete="given-name"></label>
    <label>${t.phone} *<span class="phone"><span>+7</span><input name="phone" required inputmode="tel" autocomplete="tel-national" placeholder="(700) 000-00-00"></span></label>
    <label>${t.city}<select name="city"><option value="">${t.chooseCity}</option>
      ${d.cities.map((c) => `<option value="${c.slug}" ${c.slug === opts.city ? 'selected' : ''}>${esc(cityName(c, l))}</option>`).join('')}</select></label>
    <label>${t.message}<textarea name="message" rows="2" maxlength="1000" placeholder="${esc(t.messagePh)}"></textarea></label>
    <button class="btn btn-primary" type="submit">${t.send}</button>
    <p class="small muted">${t.consent(U.privacy(l))}</p>
    <p class="form-msg" role="status" aria-live="polite"></p>
  </form>`;
}

// ---------- Отзывы ----------
const stars = (n: number, l: Lang) => `<span class="stars" role="img" aria-label="${T[l].stars(n)}">${'★'.repeat(n)}<span>${'★'.repeat(5 - n)}</span></span>`;
const reviewDate = (r: Row, l: Lang) => new Date(r.created_at).toLocaleDateString(l === 'kk' ? 'kk-KZ' : 'ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
const productReviews = (d: Data, productId: number) => d.reviews.filter((r) => r.product_id === productId);
const avgRating = (list: Row[]) => Math.round((list.reduce((a, r) => a + r.rating, 0) / list.length) * 10) / 10;

function reviewCard(r: Row, l: Lang, withProduct = false) {
  return `<article class="review">
    <div class="review-head">${stars(r.rating, l)}<time datetime="${new Date(r.created_at).toISOString().slice(0, 10)}">${reviewDate(r, l)}</time></div>
    <p>${esc(r.body)}</p>
    <footer><b>${esc(r.name)}</b>${withProduct ? ` · <a href="${U.product(l, { slug: r.product_slug, category_slug: r.category_slug })}">${esc(loc(l, r.product_name, r.product_name_kk))}</a>` : ''}</footer>
  </article>`;
}

function reviewsBlock(p: Row, l: Lang, d: Data, sent: boolean) {
  const t = T[l];
  const list = productReviews(d, p.id);
  return `<section class="reviews" id="reviews">
    <div class="reviews-head"><h2>${t.reviews}</h2>
      ${list.length ? `<p class="reviews-sum"><b>${String(avgRating(list)).replace('.', ',')}</b>${stars(Math.round(avgRating(list)), l)}<span class="muted">${t.reviewsOf(list.length)}</span></p>` : ''}</div>
    ${list.length ? `<div class="review-list">${list.map((r) => reviewCard(r, l)).join('')}</div>` : `<p class="muted">${t.reviewsEmpty}</p>`}
    <form class="review-form" id="review-form" method="post" action="/api/reviews" novalidate>
      <h3>${t.reviewAdd}</h3>
      <input type="hidden" name="product" value="${esc(p.slug)}"><input type="hidden" name="lang" value="${l}">
      <div class="hp" aria-hidden="true"><label>Website <input name="website" tabindex="-1" autocomplete="off"></label></div>
      <fieldset class="rate"><legend>${t.reviewRating} *</legend>
        <span class="rate-stars">${[5, 4, 3, 2, 1].map((n) => `<input type="radio" name="rating" value="${n}" id="rate-${n}" ${n === 5 ? 'checked' : ''}><label for="rate-${n}" title="${t.stars(n)}">★</label>`).join('')}</span>
      </fieldset>
      <label>${t.name} *<input name="name" required maxlength="60" autocomplete="given-name"></label>
      <label>${t.reviewText} *<textarea name="body" required minlength="3" maxlength="2000" rows="4" placeholder="${esc(t.reviewTextPh)}"></textarea></label>
      <button class="btn btn-primary" type="submit">${t.reviewSend}</button>
      <p class="form-msg ${sent ? 'ok' : ''}" role="status" aria-live="polite">${sent ? t.reviewSent : ''}</p>
    </form>
  </section>`;
}

function faqBlock(qa: [string, string][], l: Lang) {
  if (!qa.length) return '';
  return `<section class="faq"><h2>${T[l].faq}</h2>${qa.map(([q, a]) =>
    `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('')}</section>`;
}

// Вопросы-ответы из раздела «🌐 Сайт → Вопросы и ответы»: общие (pageId = null) или конкретной страницы
const faqOf = (d: Data, l: Lang, pageId: number | null = null): [string, string][] =>
  d.faq.filter((f) => f.page_id === pageId).map((f) => [loc(l, f.question, f.question_kk), loc(l, f.answer, f.answer_kk)]);
const commonFaq = (l: Lang, d: Data) => faqOf(d, l);

const sitePage = (d: Data, slug: string) => d.pages.find((pg) => pg.slug === slug);
const pageTitle = (d: Data, slug: string, l: Lang) => {
  const pg = sitePage(d, slug);
  return pg ? loc(l, pg.title, pg.title_kk) : slug;
};

// Текст страницы из CRM: пустая строка — новый абзац, «## » — подзаголовок, «- » — список,
// **жирный**, [текст](https://… или /адрес/). Всё остальное экранируется: HTML из базы на сайт не попадает.
function prose(src: string) {
  const inline = (s: string) => esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/(?!\/)[^\s)]*)\)/g, (_m, text, url) =>
      `<a href="${url}"${url.startsWith('/') ? '' : ' rel="noopener" target="_blank"'}>${text}</a>`);
  return src.replace(/\r/g, '').replaceAll('{site}', BRAND).trim().split(/\n{2,}/).map((block) => {
    const lines = block.split('\n').filter((x) => x.trim());
    const out: string[] = [];
    if (/^##\s+/.test(lines[0] ?? '')) out.push(`<h2>${inline(lines.shift()!.replace(/^##\s+/, ''))}</h2>`);
    if (!lines.length) return out.join('');
    if (lines.every((x) => /^\s*[-•]\s+/.test(x))) out.push(`<ul>${lines.map((x) => `<li>${inline(x.replace(/^\s*[-•]\s+/, ''))}</li>`).join('')}</ul>`);
    else out.push(`<p>${lines.map(inline).join('<br>')}</p>`);
    return out.join('');
  }).join('\n');
}
const pageBody = (pg: Row | undefined, l: Lang) => (pg ? loc(l, pg.body ?? '', pg.body_kk) : '');
const pageSeo = (pg: Row | undefined, l: Lang, title: string, desc: string) => ({
  title: pg && loc(l, pg.seo_title ?? '', pg.seo_title_kk) ? `${loc(l, pg.seo_title ?? '', pg.seo_title_kk)} | ${BRAND}` : `${title} | ${BRAND}`,
  desc: (pg && loc(l, pg.seo_description ?? '', pg.seo_description_kk)) || desc,
});

// Карта салона (Яндекс, без ключа): точка по координатам из «Филиалов», иначе поиск по адресу
function salonMap(c: Row, l: Lang, addr: string | null) {
  const src = c.lat && c.lng ? `https://yandex.kz/map-widget/v1/?ll=${c.lng},${c.lat}&z=16&pt=${c.lng},${c.lat},pm2rdm`
    : addr ? `https://yandex.kz/map-widget/v1/?text=${encodeURIComponent(`${c.name}, ${addr}`)}&z=16` : null;
  return src ? `<iframe class="salon-map" src="${esc(src)}" title="${esc(`${T[l].onMap}: ${cityName(c, l)}`)}" loading="lazy" referrerpolicy="no-referrer-when-downgrade" allowfullscreen></iframe>` : '';
}

function salonCard(c: Row, l: Lang) {
  const t = T[l];
  const addr = c.address ? loc(l, c.address, c.address_kk) : null;
  const row = (label: string, value: string) => `<div><dt>${label}</dt><dd>${value}</dd></div>`;
  return `<article class="salon">
    <h3>${esc(cityName(c, l))}</h3>
    <dl class="salon-info">
      ${addr ? row(t.address, esc(addr)) : ''}
      ${c.phone ? row(t.phone, `<a href="${phoneHref(c.phone)}">${phoneText(c.phone)}</a>`) : ''}
      ${c.opening_hours ? row(t.hours, esc(humanHours(c.opening_hours, l))) : ''}
    </dl>
    ${!addr && !c.phone && !c.opening_hours ? `<p class="muted">${t.askManager}</p>` : ''}
    ${c.whatsapp || c.map_url ? `<p class="salon-actions">
      ${c.whatsapp ? `<a class="btn btn-wa" href="${waHref(c.whatsapp)}" rel="nofollow noopener" target="_blank">${t.writeWhatsapp}</a>` : ''}
      ${c.map_url ? `<a class="btn" href="${esc(c.map_url)}" rel="noopener" target="_blank">${t.onMap}</a>` : ''}
    </p>` : ''}
    ${salonMap(c, l, addr)}</article>`;
}

// «Mo-Su 10:00-20:00» → «Пн–Вс 10:00–20:00»
function humanHours(s: string, l: Lang) {
  const days: Record<string, [string, string]> = {
    Mo: ['Пн', 'Дс'], Tu: ['Вт', 'Сс'], We: ['Ср', 'Ср'], Th: ['Чт', 'Бс'], Fr: ['Пт', 'Жм'], Sa: ['Сб', 'Сн'], Su: ['Вс', 'Жс'],
  };
  return s.replace(/\b(Mo|Tu|We|Th|Fr|Sa|Su)\b/g, (m) => days[m][l === 'kk' ? 1 : 0]).replace(/-/g, '–');
}

const shuffle = <X>(a: X[]) => a.map((x) => [Math.random(), x] as const).sort((x, y) => x[0] - y[0]).map((x) => x[1]);

// ---------- Страницы ----------
// Слайдер главной (раздел «🌐 Сайт → Слайдер»). Заголовок страницы (h1) остаётся поисковым — над слайдами,
// заголовки слайдов — h2. Без JavaScript виден первый слайд.
function slider(l: Lang, d: Data, h1: string) {
  const t = T[l];
  const n = d.slides.length;
  return `<section class="slider" data-slider aria-roledescription="carousel" aria-label="${esc(BRAND)}">
    <div class="slider-h1 wrap"><h1>${esc(h1)}</h1></div>
    ${d.slides.map((s, i) => {
      const media = s.media_type === 'video'
        ? `<video class="slide-media" src="${esc(s.media_url)}" muted loop playsinline ${i === 0 ? 'autoplay preload="auto"' : 'preload="none"'} aria-hidden="true"></video>`
        : s.media_type === 'image'
          ? `<img class="slide-media" src="${esc(s.media_url)}" alt="" ${i === 0 ? 'fetchpriority="high"' : 'loading="lazy"'} decoding="async">`
          : '';
      const btn = loc(l, s.button_text ?? '', s.button_text_kk);
      const text = loc(l, s.text ?? '', s.text_kk);
      return `<div class="slide ${i === 0 ? 'on' : ''}" role="group" aria-roledescription="slide" aria-label="${t.slideOf(i + 1, n)}" ${i === 0 ? '' : 'aria-hidden="true"'}>
        ${media}<div class="slide-shade"></div>
        <div class="wrap slide-body">
          <h2 class="slide-title">${esc(loc(l, s.title, s.title_kk))}</h2>
          ${text ? `<p class="slide-text">${esc(text)}</p>` : ''}
          ${btn && s.link ? `<p><a class="btn btn-accent" href="${esc(s.link)}" ${s.link.startsWith('http') ? 'rel="noopener" target="_blank"' : ''} ${i === 0 ? '' : 'tabindex="-1"'}>${esc(btn)}</a></p>` : ''}
        </div></div>`;
    }).join('')}
    ${n > 1 ? `<div class="slider-nav wrap">
      <button type="button" class="slider-arrow" data-prev aria-label="${t.slidePrev}">‹</button>
      <div class="slider-dots">${d.slides.map((_, i) => `<button type="button" data-go="${i}" aria-label="${t.slideOf(i + 1, n)}" ${i === 0 ? 'aria-current="true"' : ''}></button>`).join('')}</div>
      <button type="button" class="slider-arrow" data-next aria-label="${t.slideNext}">›</button>
    </div>` : ''}
  </section>`;
}

function pageHome(l: Lang, d: Data) {
  const t = T[l];
  const citiesIn = joinList(d.cities.map((c) => (l === 'kk' ? cityName(c, l) : cityIn(c, l))), l);
  const faq = commonFaq(l, d);
  const body = `
    ${d.slides.length ? slider(l, d, t.heroTitle(citiesIn)) : `<section class="hero"><div class="hero-text">
      <p class="eyebrow">${esc(BRAND)}</p>
      <h1>${esc(t.heroTitle(citiesIn))}</h1>
      <p class="lead-text">${t.heroText}</p>
      <p class="hero-actions"><a class="btn btn-accent" href="${U.catalog(l)}">${t.toCatalog}</a> <a class="btn btn-ghost" href="${U.contacts(l)}">${t.leadTitle}</a></p>
    </div><img class="hero-art" src="${LOGO}" alt="" width="512" height="512" fetchpriority="high"></section>`}
    <section class="block"><h2>${t.categories}</h2><div class="cats">${d.cats.map((c) => {
      const inCat = d.products.filter((p) => p.category_slug === c.slug);
      const prices = inCat.map((p) => Number(p.price_from));
      const photo = inCat.find((p) => p.main_image);
      return `<a class="cat" href="${U.cat(l, c.slug)}">
        <span class="cat-img">${photo ? `<img src="${esc(photo.main_image)}" alt="" loading="lazy" width="600" height="450">` : placeholder(catName(c, l))}</span>
        <span class="cat-text"><b>${esc(catName(c, l))}</b>
        <span>${c.products_count} · ${l === 'kk' ? `${money(Math.min(...prices))} ${t.priceFrom}` : `${t.priceFrom} ${money(Math.min(...prices))}`}</span>
        <span class="cat-more">${t.details} →</span></span></a>`;
    }).join('')}</div></section>
    <section class="block"><h2>${t.popular}</h2>${grid(d.products.slice(0, 8), l, d)}
      <p class="block-more"><a class="btn" href="${U.catalog(l)}">${t.toCatalog}</a></p></section>
    <section class="block band"><h2>${t.howToBuy}</h2><ol class="steps">${t.steps.map(([h, p]) => `<li><b>${h}</b><span>${p}</span></li>`).join('')}</ol></section>
    ${d.reviews.length ? `<section class="block reviews-home"><h2>${t.reviewsHome}</h2><div class="review-list">${shuffle(d.reviews).slice(0, 6).map((r) => reviewCard(r, l, true)).join('')}</div></section>` : ''}
    ${faqBlock(faq, l)}`;
  return layout({
    lang: l, path: '/', d, body,
    title: t.title.home(BRAND, joinList(d.cities.map((c) => (l === 'kk' ? cityName(c, l) : cityIn(c, l))), l)),
    desc: t.desc.home(citiesIn),
    ld: [{ '@type': 'WebSite', '@id': `${SITE_URL}/#website`, url: `${SITE_URL}/`, name: BRAND, inLanguage: ['ru-KZ', 'kk-KZ'], publisher: { '@id': ORG_ID } },
      ...d.cities.map((c) => storeLd(c, l)), faqLd(faq)],
  });
}

function pageCatalog(l: Lang, d: Data, cat?: Row) {
  const t = T[l];
  const products = cat ? d.products.filter((p) => p.category_slug === cat.slug) : d.products;
  const trail: [string, string][] = [[t.home, U.home(l)], [t.catalog, U.catalog(l)]];
  if (cat) trail.push([catName(cat, l), U.cat(l, cat.slug)]);
  const from = money(Math.min(...products.map((p) => Number(p.price_from))));
  const intro = cat ? loc(l, cat.intro ?? '', cat.intro_kk) : '';
  const body = `${pageHead(trail, cat ? catName(cat, l) : t.catalog, intro)}
    <div class="chips">
      <a class="chip ${cat ? '' : 'on'}" href="${U.catalog(l)}">${t.allProducts} <span>${d.products.length}</span></a>${d.cats.map((c) => `<a class="chip ${c.slug === cat?.slug ? 'on' : ''}" href="${U.cat(l, c.slug)}">${esc(catName(c, l))} <span>${c.products_count}</span></a>`).join('')}</div>
    ${grid(products, l, d)}
    ${cat ? `<section><h2>${t.ourSalons}</h2><div class="chips">${d.cities.map((c) =>
      `<a class="chip" href="${U.cityCat(l, c.slug, cat.slug)}">${esc(t.catIn(catName(cat, l), cityIn(c, l)))}</a>`).join('')}</div></section>` : ''}`;
  return layout({
    lang: l, path: cat ? `/catalog/${cat.slug}/` : '/catalog/', d, body,
    title: cat ? t.title.category(catName(cat, l), from, BRAND) : t.title.catalog(BRAND),
    desc: cat ? t.desc.category(catName(cat, l), products.length, from) : t.desc.catalog,
    ld: [crumbsLd(trail), listLd(products, l)],
  });
}

function productLd(p: Row, l: Lang, url: string, reviews: Row[] = []) {
  const name = loc(l, p.name, p.name_kk);
  const images = p.images.map((i: Row) => abs(i.url));
  const offer = (v: Row) => ({
    '@type': 'Offer', url, priceCurrency: 'KZT', price: Number(v.price), itemCondition: 'https://schema.org/NewCondition',
    availability: isPre(p, v.city_ids) ? 'https://schema.org/PreOrder' : v.city_ids.length ? 'https://schema.org/InStock' : 'https://schema.org/BackOrder',
    ...(isPre(p, v.city_ids) && p.preorder_date ? { availabilityStarts: p.preorder_date } : {}),
    seller: { '@id': ORG_ID },
  });
  const size = (v: number | null) => (v ? { '@type': 'QuantitativeValue', value: v, unitCode: 'CMT' } : undefined);
  const attrs = Object.entries(l === 'kk' && Object.keys(p.attributes_kk ?? {}).length ? p.attributes_kk : p.attributes)
    .map(([k, v]) => ({ '@type': 'PropertyValue', name: k, value: v }));
  const base = {
    name, description: loc(l, p.description ?? p.short_description ?? '', p.description_kk ?? p.short_description_kk),
    category: loc(l, p.category, p.category_kk), url,
    ...(images.length ? { image: images } : {}),
    ...(p.width_cm ? { width: size(p.width_cm), depth: size(p.depth_cm), height: size(p.height_cm) } : {}),
    ...(attrs.length ? { additionalProperty: attrs } : {}),
    ...(reviews.length ? {
      aggregateRating: { '@type': 'AggregateRating', ratingValue: avgRating(reviews), reviewCount: reviews.length, bestRating: 5, worstRating: 1 },
      review: reviews.slice(0, 10).map((r) => ({
        '@type': 'Review', author: { '@type': 'Person', name: r.name }, datePublished: new Date(r.created_at).toISOString().slice(0, 10),
        reviewBody: r.body, reviewRating: { '@type': 'Rating', ratingValue: r.rating, bestRating: 5, worstRating: 1 },
      })),
    } : {}),
  };
  if (p.variants.length === 1) return { '@type': 'Product', ...base, sku: p.variants[0].sku, offers: offer(p.variants[0]) };
  // Несколько цветов — группа товаров: у каждого цвета свой артикул, цена и наличие
  return {
    '@type': 'ProductGroup', ...base, productGroupID: p.slug, variesBy: ['https://schema.org/color'],
    hasVariant: p.variants.map((v: Row) => ({
      '@type': 'Product', name: `${name} — ${loc(l, v.name, v.name_kk)}`, sku: v.sku, color: loc(l, v.name, v.name_kk),
      ...(p.images.some((i: Row) => i.variant_id === v.id) ? { image: abs(p.images.find((i: Row) => i.variant_id === v.id).url) } : {}),
      offers: offer(v),
    })),
  };
}

function pageProduct(l: Lang, d: Data, p: Row, reviewSent = false) {
  const t = T[l];
  const name = prodName(p, l);
  const cat = d.cats.find((c) => c.slug === p.category_slug);
  const trail: [string, string][] = [[t.home, U.home(l)], [t.catalog, U.catalog(l)]];
  if (cat) trail.push([catName(cat, l), U.cat(l, cat.slug)]);
  trail.push([name, U.product(l, p)]);
  const v0 = p.variants.find((v: Row) => v.city_ids.length) ?? p.variants[0];
  const prices = p.variants.map((v: Row) => Number(v.price));
  const minPrice = money(Math.min(...prices));
  const allCities = new Set(p.variants.flatMap((v: Row) => v.city_ids));
  const stockCities = d.cities.filter((c) => allCities.has(c.id));
  const attrs = Object.entries(l === 'kk' && Object.keys(p.attributes_kk ?? {}).length ? p.attributes_kk : p.attributes) as [string, string][];
  const dims = p.width_cm && p.depth_cm && p.height_cm ? `${p.width_cm} × ${p.depth_cm} × ${p.height_cm} ${t.cm}` : null;
  const desc = loc(l, p.description ?? '', p.description_kk);
  const short = loc(l, p.short_description ?? '', p.short_description_kk);
  const imgs: Row[] = p.images.length ? p.images : [];
  const first = imgs.find((i) => i.variant_id === v0.id) ?? imgs[0];
  // Строка наличия цвета: в салонах / предзаказ / под заказ (её же подставляет site.js при смене цвета)
  const stockLine = (v: Row) => {
    const here = v.city_ids.length ? `✓ ${t.inStockIn}: ${d.cities.filter((c) => v.city_ids.includes(c.id)).map((c) => cityName(c, l)).join(', ')}` : '';
    if (isPre(p, v.city_ids)) return `🕒 ${preText(p, l)}${here ? ` · ${here}` : ''}`;
    return here || t.q.stockNone;
  };
  const anyPre = p.variants.some((v: Row) => isPre(p, v.city_ids));
  const noStockAnswer = anyPre ? `${preText(p, l)}.` : t.q.stockNone;

  // Факты одним списком — их удобно цитировать поисковикам и ИИ-ассистентам
  const facts = [
    short && `${name}: ${short.charAt(0).toLowerCase()}${short.slice(1)}.`,
    `${l === 'kk' ? 'Бағасы' : 'Цена'}: ${prices.length > 1 && Math.min(...prices) !== Math.max(...prices) ? (l === 'kk' ? `${minPrice} бастап` : `от ${minPrice}`) : minPrice}.`,
    dims && `${t.size}: ${dims}.`,
    p.variants.length > 1 && `${l === 'kk' ? 'Түстері' : 'Цвета'}: ${p.variants.map((v: Row) => loc(l, v.name, v.name_kk)).join(', ')}.`,
    ...attrs.map(([k, v]) => `${k}: ${v}.`),
    stockCities.length ? `${t.inStockIn}: ${stockCities.map((c) => cityName(c, l)).join(', ')}.` : noStockAnswer,
    stockCities.length && anyPre && `${preText(p, l)}.`,
  ].filter(Boolean);
  const faq: [string, string][] = [
    [t.q.stock(name), stockCities.length ? t.q.stockA(stockCities.map((c) => cityName(c, l)).join(', ')) : noStockAnswer],
    ...(dims ? [[t.q.size(name), `${t.size}: ${dims}.`] as [string, string]] : []),
    ...commonFaq(l, d),
  ];
  const related = d.products.filter((x) => x.category_slug === p.category_slug && x.slug !== p.slug).slice(0, 4);
  const variantsJson = JSON.stringify(p.variants.map((v: Row) => ({
    id: v.id, sku: v.sku, price: money(v.price), old: v.old_price ? money(v.old_price) : null,
    img: imgs.find((i) => i.variant_id === v.id)?.url ?? null, stock: stockLine(v), pre: isPre(p, v.city_ids),
  }))).replace(/</g, '\\u003c');

  const body = `${crumbs(trail)}
  <div class="product">
    <div class="gallery">
      <div class="gallery-main">${first ? `<img id="main-img" src="${esc(first.url)}" alt="${esc(loc(l, first.alt, name))}" fetchpriority="high" width="900" height="675">` : placeholder(name)}</div>
      ${imgs.length > 1 ? `<div class="thumbs">${imgs.map((i) => `<button type="button" data-img="${esc(i.url)}"><img src="${esc(i.url)}" alt="${esc(loc(l, i.alt, name))}" loading="lazy" width="120" height="90"></button>`).join('')}</div>` : ''}
    </div>
    <div class="buy">
      ${cat ? `<a class="eyebrow" href="${U.cat(l, cat.slug)}">${esc(catName(cat, l))}</a>` : ''}
      <h1>${esc(name)}</h1>
      ${short ? `<p class="lead-text">${esc(short)}</p>` : ''}
      <p class="price big" id="price"><s class="old-price" id="price-old" ${v0.old_price ? '' : 'hidden'}>${v0.old_price ? money(v0.old_price) : ''}</s>
        <span id="price-now">${money(v0.price)}</span></p>
      ${p.variants.length > 1 ? `<fieldset class="swatches"><legend>${t.color}</legend>${p.variants.map((v: Row) => `
        <label class="swatch" title="${esc(loc(l, v.name, v.name_kk))}"><input type="radio" name="variant" value="${v.id}" ${v.id === v0.id ? 'checked' : ''}>
          <span style="--c:${esc(v.color_hex ?? '#ccc')}"></span>${esc(loc(l, v.name, v.name_kk))}</label>`).join('')}</fieldset>` : ''}
      <p class="muted small">${t.sku}: <span id="sku">${esc(v0.sku)}</span></p>
      <p class="stock-line ${isPre(p, v0.city_ids) ? 'pre' : ''}" id="stock">${esc(stockLine(v0))}</p>
      <p><a class="btn btn-primary btn-block" id="lead-btn" href="#lead" data-pre="${t.preorderBtn}" data-std="${t.leadTitle}">${isPre(p, v0.city_ids) ? t.preorderBtn : t.leadTitle}</a></p>
      ${stockCities.length ? `<p class="buy-info">${stockCities.map((c) => `<a href="${U.city(l, c.slug)}">📍 ${esc(t.salonIn(cityIn(c, l)))}</a>`).join('')}</p>` : ''}
      <script type="application/json" id="variants">${variantsJson}</script>
      <p class="muted small">${l === 'kk' ? 'Баға мен қойма деректері' : 'Цена и наличие на'} ${new Date().toLocaleDateString('ru-RU')}</p>
    </div>
  </div>
  <div class="two-col">
    <section><h2>${t.specs}</h2><table class="specs"><tbody>
      ${dims ? `<tr><th>${t.width}</th><td>${p.width_cm} ${t.cm}</td></tr><tr><th>${t.depth}</th><td>${p.depth_cm} ${t.cm}</td></tr><tr><th>${t.height}</th><td>${p.height_cm} ${t.cm}</td></tr>` : ''}
      ${attrs.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}
      ${p.variants.length > 1 ? `<tr><th>${t.color}</th><td>${esc(p.variants.map((v: Row) => loc(l, v.name, v.name_kk)).join(', '))}</td></tr>` : ''}
    </tbody></table></section>
    <section><h2>${t.facts}</h2><ul class="facts">${facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></section>
  </div>
  ${desc ? `<section><h2>${t.description}</h2><div class="prose">${desc.split(/\n{2,}/).map((para) => `<p>${esc(para)}</p>`).join('')}</div></section>` : ''}
  ${leadForm(l, d, { product: p, sku: v0.sku, title: `${t.leadProduct}: ${name}` })}
  ${faqBlock(faq, l)}
  ${reviewsBlock(p, l, d, reviewSent)}
  ${related.length ? `<section><h2>${t.related}</h2>${grid(related, l, d)}</section>` : ''}`;

  const seoTitle = loc(l, p.seo_title !== p.name ? p.seo_title : '', p.seo_title_kk !== p.name_kk ? p.seo_title_kk : '');
  return layout({
    lang: l, path: `/catalog/${p.category_slug}/${p.slug}/`, d, body, ogType: 'product',
    title: seoTitle ? `${seoTitle} | ${BRAND}` : t.title.product(name, minPrice, BRAND),
    desc: (loc(l, p.seo_description ?? '', p.seo_description_kk) || short || name) + (dims ? ` ${t.size}: ${dims}.` : '')
      + (stockCities.length ? ` ${t.inStockIn}: ${stockCities.map((c) => cityName(c, l)).join(', ')}.` : ''),
    image: first?.url, preload: first?.url,
    ld: [crumbsLd(trail), productLd(p, l, abs(U.product(l, p)), productReviews(d, p.id)), faqLd(faq)],
  });
}

function pageCity(l: Lang, d: Data, c: Row, cat?: Row) {
  const t = T[l];
  const inCity = cityIn(c, l);
  const here = d.products.filter((p) => p.city_ids.includes(c.id) && (!cat || p.category_slug === cat.slug));
  const trail: [string, string][] = [[t.home, U.home(l)], [t.furnitureIn(inCity), U.city(l, c.slug)]];
  if (cat) trail.push([t.catIn(catName(cat, l), inCity), U.cityCat(l, c.slug, cat.slug)]);
  const catsHere = d.cats.filter((k) => d.products.some((p) => p.category_slug === k.slug && p.city_ids.includes(c.id)));
  const body = `${pageHead(trail, cat ? t.catIn(catName(cat, l), inCity) : t.furnitureIn(inCity))}
    ${cat ? '' : `<div class="salons salon-one">${salonCard(c, l)}</div>`}
    ${catsHere.length ? `<div class="chips">${catsHere.map((k) => `<a class="chip ${k.slug === cat?.slug ? 'on' : ''}" href="${U.cityCat(l, c.slug, k.slug)}">${esc(catName(k, l))}</a>`).join('')}</div>` : ''}
    <h2>${esc(t.inCityStock(inCity))}</h2>
    ${here.length ? grid(here, l, d) : `<p class="muted">${t.emptyCityCat}</p>`}
    ${cat ? `<p><a href="${U.cat(l, cat.slug)}">${t.allProducts}: ${esc(catName(cat, l))}</a></p>` : ''}
    <section><h2>${t.otherCities}</h2><div class="chips">${d.cities.filter((x) => x.id !== c.id).map((x) =>
      `<a class="chip" href="${cat ? U.cityCat(l, x.slug, cat.slug) : U.city(l, x.slug)}">${esc(cityName(x, l))}</a>`).join('')}</div></section>
    ${leadForm(l, d, { city: c.slug })}`;
  return layout({
    lang: l, path: cat ? `/${c.slug}/${cat.slug}/` : `/${c.slug}/`, d, body,
    title: cat ? t.title.cityCat(catName(cat, l), inCity, BRAND) : t.title.city(inCity, BRAND),
    desc: cat ? t.desc.cityCat(catName(cat, l), inCity) : t.desc.city(inCity),
    noindex: !here.length, // пустая страница города не нужна в поиске
    ld: [crumbsLd(trail), ...(cat ? [] : [storeLd(c, l)]), ...(here.length ? [listLd(here, l)] : [])],
  });
}

// Тексты «Доставки», «Контактов» и «Политики» правятся в «🌐 Сайт → Страницы»; списки и салоны подставляются из базы
function pageDelivery(l: Lang, d: Data) {
  const t = T[l];
  const pg = sitePage(d, 'delivery');
  const title = pageTitle(d, 'delivery', l);
  const faq = [...commonFaq(l, d), ...(pg ? faqOf(d, l, pg.id) : [])];
  const list = (kind: string) => `<ul>${d.refs.filter((r) => r.kind === kind).map((r) => `<li>${esc(loc(l, r.name, r.name_kk))}</li>`).join('')}</ul>`;
  const trail: [string, string][] = [[t.home, U.home(l)], [title, U.delivery(l)]];
  const body = `${pageHead(trail, title)}
    <div class="two-col"><section><h2>${t.deliveryMethods}</h2>${list('delivery')}</section>
    <section><h2>${t.payment}</h2>${list('payment')}</section></div>
    ${pageBody(pg, l) ? `<div class="prose">${prose(pageBody(pg, l))}</div>` : ''}
    <p class="more-link">${t.pickupFrom}: <a href="${U.contacts(l)}">${esc(pageTitle(d, 'contacts', l))} →</a></p>
    ${faqBlock(faq, l)}`;
  return layout({ lang: l, path: '/delivery/', d, body, ...pageSeo(pg, l, title, t.desc.delivery),
    ld: [crumbsLd(trail), ...(faq.length ? [faqLd(faq)] : [])] });
}

// Соцсети из .env (SITE_SOCIAL): «Instagram · stoly_sklad.semey»
const socialLabel = (u: string) => {
  try {
    const x = new URL(u);
    const site = x.hostname.replace(/^www\./, '').split('.')[0];
    const handle = x.pathname.split('/').filter(Boolean)[0];
    return `${site.charAt(0).toUpperCase()}${site.slice(1)}${handle ? ` · ${handle}` : ''}`;
  } catch { return u; }
};

// Контакты: названия городов — вкладки; под выбранной — данные салона и большая карта.
// Без JavaScript видны все города подряд (их же читают поисковики).
function contactTabs(l: Lang, d: Data) {
  const t = T[l];
  const has = (c: Row) => c.address || c.phone || c.opening_hours;
  const first = d.cities.find(has) ?? d.cities[0];
  const row = (label: string, value: string) => `<div><dt>${label}</dt><dd>${value}</dd></div>`;
  return `<div class="ctabs" data-tabs>
    <div class="ctabs-list" role="tablist" aria-label="${t.ourSalons}">${d.cities.map((c) =>
      `<a href="#${c.slug}" role="tab" id="tab-${c.slug}" aria-controls="salon-${c.slug}" data-slug="${c.slug}" aria-selected="${c === first}" class="ctab ${c === first ? 'on' : ''}">${esc(cityName(c, l))}</a>`).join('')}</div>
    ${d.cities.map((c) => {
      const addr = c.address ? loc(l, c.address, c.address_kk) : null;
      return `<section class="ctab-panel" id="salon-${c.slug}" data-slug="${c.slug}" role="tabpanel" aria-labelledby="tab-${c.slug}" data-first="${c === first}">
        <h2>${esc(t.salonIn(cityIn(c, l)))}</h2>
        ${has(c) ? `<dl class="salon-info">
          ${addr ? row(t.address, esc(addr)) : ''}
          ${c.phone ? row(t.phone, `<a href="${phoneHref(c.phone)}">${phoneText(c.phone)}</a>`) : ''}
          ${c.whatsapp ? row('WhatsApp', `<a href="${waHref(c.whatsapp)}" rel="nofollow noopener" target="_blank">${phoneText(c.whatsapp)}</a>`) : ''}
          ${c.opening_hours ? row(t.hours, esc(humanHours(c.opening_hours, l))) : ''}
          ${SOCIAL.length ? row(t.socials, SOCIAL.map((u) => `<a href="${esc(u)}" rel="noopener" target="_blank">${esc(socialLabel(u))}</a>`).join('<br>')) : ''}
        </dl>` : `<p class="muted">${t.askManager}</p>`}
        <p class="salon-actions">
          ${c.phone ? `<a class="btn btn-primary" href="${phoneHref(c.phone)}">${t.callUs}</a>` : ''}
          ${c.whatsapp ? `<a class="btn btn-wa" href="${waHref(c.whatsapp)}" rel="nofollow noopener" target="_blank">${t.writeWhatsapp}</a>` : ''}
          ${c.map_url ? `<a class="btn" href="${esc(c.map_url)}" rel="noopener" target="_blank">${t.onMap}</a>` : ''}
          <a class="btn" href="${U.city(l, c.slug)}">${t.catalog} — ${esc(cityName(c, l))}</a>
        </p>
        ${salonMap(c, l, addr)}
      </section>`;
    }).join('')}
  </div>`;
}

function pageContacts(l: Lang, d: Data) {
  const t = T[l];
  const pg = sitePage(d, 'contacts');
  const title = pageTitle(d, 'contacts', l);
  const faq = pg ? faqOf(d, l, pg.id) : [];
  const trail: [string, string][] = [[t.home, U.home(l)], [title, U.contacts(l)]];
  const body = `${pageHead(trail, title)}
    <div class="contact">
      <div class="contact-info">
        ${pageBody(pg, l) ? `<div class="prose">${prose(pageBody(pg, l))}</div>` : ''}
        ${contactTabs(l, d)}
      </div>
      ${leadForm(l, d)}
    </div>${faqBlock(faq, l)}`;
  return layout({ lang: l, path: '/contacts/', d, body, ...pageSeo(pg, l, title, t.desc.contacts),
    ld: [crumbsLd(trail), ...d.cities.map((c) => storeLd(c, l)), ...(faq.length ? [faqLd(faq)] : [])] });
}

// Политика и страницы, добавленные в CRM: заголовок, текст, вопросы-ответы этой страницы
// shortcut: текст политики — шаблон, перед запуском его должен проверить юрист (закон РК «О персональных данных и их защите»)
function pageStatic(l: Lang, d: Data, pg: Row) {
  const t = T[l];
  const title = loc(l, pg.title, pg.title_kk);
  const faq = faqOf(d, l, pg.id);
  const trail: [string, string][] = [[t.home, U.home(l)], [title, U.page(l, pg.slug)]];
  const text = pageBody(pg, l);
  const body = `${pageHead(trail, title)}<div class="prose">${prose(text)}</div>${faqBlock(faq, l)}`;
  const firstPara = text.replaceAll('{site}', BRAND).replace(/^##.*$/gm, '').replace(/[*[\]]|\(.*?\)/g, '').trim().split(/\n/)[0]?.slice(0, 160) ?? '';
  return layout({ lang: l, path: `/${pg.slug}/`, d, body, ...pageSeo(pg, l, title, firstPara || title),
    ld: [crumbsLd(trail), ...(faq.length ? [faqLd(faq)] : [])] });
}

function pageThanks(l: Lang, d: Data) {
  const t = T[l];
  return layout({ lang: l, path: '/thanks/', d, noindex: true, title: `${t.thanksTitle} | ${BRAND}`, desc: t.sent,
    body: `<section class="center"><h1>✓ ${t.thanksTitle}</h1><p class="lead-text">${t.sent}</p><p><a class="btn btn-primary" href="${U.catalog(l)}">${t.back}</a></p></section>` });
}

function page404(l: Lang, d: Data) {
  const t = T[l];
  return layout({ lang: l, path: '/404/', d, noindex: true, title: `${t.notFound} | ${BRAND}`, desc: t.notFoundText,
    body: `<section class="nf">
      <div class="nf-code" aria-hidden="true">4<span>0</span>4</div>
      <h1>${t.notFound}</h1>
      <p class="lead-text">${t.notFoundText}</p>
      <div class="nf-actions"><a class="btn btn-primary" href="${U.catalog(l)}">${t.toCatalog}</a>
        <a class="btn" href="${U.home(l)}">${t.toHome}</a></div>
      ${d.cats.length ? `<div class="chips">${d.cats.map((c) => `<a class="chip" href="${U.cat(l, c.slug)}">${esc(catName(c, l))}</a>`).join('')}</div>` : ''}
    </section>
    ${d.products.length ? `<section><h2>${t.popular}</h2>${grid(d.products.slice(0, 4), l, d)}</section>` : ''}` });
}

// Заглушка «технические работы»: отдельная страница без меню и каталога — ссылки всё равно вели бы на неё же
function pageMaintenance(l: Lang, d: Data) {
  const t = T[l];
  const salons = d.cities.filter((c) => c.phone).map((c) => `<div class="maint-salon">
      <span>${esc(cityName(c, l))}</span>
      <a class="maint-phone" href="${phoneHref(c.phone)}">${phoneText(c.phone)}</a>
      ${c.whatsapp ? `<a class="maint-wa" href="${waHref(c.whatsapp)}" rel="noopener" target="_blank">WhatsApp</a>` : ''}
    </div>`).join('');
  return `<!doctype html>
<html lang="${t.htmlLang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(t.maintenance)} | ${esc(BRAND)}</title>
<meta name="theme-color" content="#000000">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&display=swap">
<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="stylesheet" href="${CSS}">
${analytics(d.settings.gtm_id)}
</head>
<body class="maint">
${gtmNoscript(d.settings.gtm_id)}
<main class="maint-in">
  <img class="maint-logo" src="${LOGO}" alt="${esc(BRAND)}" width="96" height="96">
  <span class="maint-badge"><i></i>${t.maintenanceBadge}</span>
  <h1>${esc(t.maintenance)}</h1>
  <p class="maint-text">${esc(t.maintenanceText)}</p>
  <div class="maint-bar" aria-hidden="true"><span></span></div>
  ${salons ? `<p class="maint-call">${t.maintenanceCall}</p><div class="maint-salons">${salons}</div>` : ''}
  <footer class="maint-foot"><span>© ${new Date().getFullYear()} ${esc(BRAND)}</span>
    <a href="${l === 'kk' ? '/' : '/kk/'}" lang="${T[t.other].htmlLang}">${t.switchLabel}</a></footer>
</main>
</body>
</html>`;
}

// ---------- Файлы для роботов ----------
function sitemap(d: Data) {
  const paths: [string, string | null][] = [['/', null], ['/catalog/', null]];
  for (const pg of d.pages) paths.push([`/${pg.slug}/`, new Date(pg.updated_at).toISOString().slice(0, 10)]);
  for (const c of d.cats) paths.push([`/catalog/${c.slug}/`, null]);
  for (const p of d.products) paths.push([`/catalog/${p.category_slug}/${p.slug}/`, new Date(p.updated_at).toISOString().slice(0, 10)]);
  for (const c of d.cities) {
    paths.push([`/${c.slug}/`, null]);
    for (const k of d.cats) if (d.products.some((p) => p.category_slug === k.slug && p.city_ids.includes(c.id))) paths.push([`/${c.slug}/${k.slug}/`, null]);
  }
  const alt = (p: string) => `<xhtml:link rel="alternate" hreflang="ru-KZ" href="${abs(p)}"/><xhtml:link rel="alternate" hreflang="kk-KZ" href="${abs('/kk' + p)}"/><xhtml:link rel="alternate" hreflang="x-default" href="${abs(p)}"/>`;
  const urls = paths.flatMap(([p, mod]) => ['', '/kk'].map((pf) =>
    `<url><loc>${abs(pf + p)}</loc>${mod ? `<lastmod>${mod}</lastmod>` : ''}${alt(p)}</url>`));
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join('\n')}\n</urlset>\n`;
}

function robots() {
  // ИИ-поисковики разрешены явно: сайт хочет попадать в ответы ChatGPT, Perplexity, Gemini, Claude
  return `User-agent: *
Allow: /
Disallow: /crm/
Disallow: /api/
Disallow: /thanks/
Disallow: /kk/thanks/

User-agent: GPTBot
User-agent: OAI-SearchBot
User-agent: ChatGPT-User
User-agent: PerplexityBot
User-agent: ClaudeBot
User-agent: Claude-SearchBot
User-agent: Google-Extended
User-agent: YandexAdditional
Allow: /
Disallow: /crm/
Disallow: /api/

Sitemap: ${SITE_URL}/sitemap.xml
`;
}

// llms.txt — краткая справка о магазине для ИИ-ассистентов (https://llmstxt.org); full — со всеми товарами
function llms(d: Data, full: boolean) {
  const l: Lang = 'ru';
  const pay = d.refs.filter((r) => r.kind === 'payment').map((r) => r.name).join(', ');
  const del = d.refs.filter((r) => r.kind === 'delivery').map((r) => r.name).join(', ');
  const salon = (c: Row) => [`- [${c.name}](${abs(U.city(l, c.slug))})`, c.address && `адрес: ${c.address}`,
    c.phone && `телефон: +${c.phone}`, c.whatsapp && `WhatsApp: +${c.whatsapp}`, c.opening_hours && `часы: ${humanHours(c.opening_hours, l)}`]
    .filter(Boolean).join('; ');
  const prod = (p: Row) => {
    const cities = d.cities.filter((c) => p.city_ids.includes(c.id)).map((c) => c.name);
    return `- [${p.name}](${abs(U.product(l, p))}): ${priceText(p, l)}${p.short_description ? `; ${p.short_description}` : ''}; ${[isPre(p, p.city_ids) && preText(p, l).toLowerCase(), cities.length ? `в наличии: ${cities.join(', ')}` : !isPre(p, p.city_ids) && 'под заказ'].filter(Boolean).join('; ')}`;
  };
  return `# ${BRAND}

> Магазин столов и стульев в Казахстане: обеденные столы, столы-трансформеры и стулья. Салоны: ${d.cities.map((c) => c.name).join(', ')}. Цены в тенге (₸) указаны на сайте и актуальны на момент загрузки страницы. Сайт на русском и казахском (/kk/).

## Как купить
- Оставить заявку на любой странице сайта или написать в WhatsApp салона — менеджер перезвонит и оформит заказ.
${pay ? `- Оплата: ${pay}.\n` : ''}${del ? `- Доставка: ${del}. Стоимость и сроки называет менеджер.\n` : ''}
## Салоны
${d.cities.map(salon).join('\n')}

## Каталог
${d.cats.map((c) => `### [${c.name}](${abs(U.cat(l, c.slug))})\n${c.intro ? c.intro + '\n' : ''}${full ? d.products.filter((p) => p.category_slug === c.slug).map(prod).join('\n') : ''}`).join('\n\n')}

## Страницы
- [Каталог](${abs(U.catalog(l))})
${d.pages.map((pg) => `- [${pg.title}](${abs(U.page(l, pg.slug))})`).join('\n')}
- [Казахская версия](${abs(U.home('kk'))})
${full ? '' : `\n## Optional\n- [Полный список товаров с ценами и наличием](${SITE_URL}/llms-full.txt)\n`}`;
}

// ---------- Заявки ----------
// shortcut: лимит в памяти по IP, сбрасывается при перезапуске; для нескольких серверов нужен общий (Redis/база).
const leadHits = new Map<string, number[]>();
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'gclid', 'yclid', 'fbclid'];

async function postLead(req: FastifyRequest, reply: FastifyReply) {
  const b = (req.body ?? {}) as Record<string, any>;
  const isForm = !String(req.headers['content-type'] ?? '').includes('json');
  const lang: Lang = b.lang === 'kk' ? 'kk' : 'ru';
  const done = () => (isForm ? reply.redirect(U.thanks(lang), 303) : { ok: true });
  if (b.website) return done(); // скрытое поле заполняют только боты — делаем вид, что всё хорошо

  const now = Date.now();
  const hits = (leadHits.get(req.ip) ?? []).filter((t) => now - t < 10 * 60_000);
  if (hits.length >= 5) return reply.code(429).send({ error: lang === 'kk' ? 'Тым көп өтінім. Кейінірек қайталаңыз.' : 'Слишком много заявок. Попробуйте позже.' });
  hits.push(now);
  leadHits.set(req.ip, hits);

  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : null);
  const utmSrc = typeof b.utm === 'string' ? (() => { try { return JSON.parse(b.utm); } catch { return {}; } })() : (b.utm ?? b);
  const utm = Object.fromEntries(UTM_KEYS.filter((k) => typeof utmSrc?.[k] === 'string').map((k) => [k, utmSrc[k].slice(0, 200)]));
  const page = str(req.headers.referer, 500);
  const [{ id }] = await withUser(null, async (c) => (await c.query('SELECT create_lead($1, $2, $3, $4, $5, $6, $7, $8, $9) AS id', [
    str(b.name, 100), str(b.phone, 30), str(b.city, 50), str(b.product, 200), str(b.sku, 100),
    str(b.message, 1000), lang, page, JSON.stringify(utm),
  ])).rows);
  // В чат филиала — не дожидаясь Telegram: покупатель сразу видит «спасибо»
  notifyLead(id, req.log).catch((err) => req.log.error({ err }, 'Telegram: ошибка отправки заявки'));
  return done();
}

const reviewHits = new Map<string, number[]>();

async function postReview(req: FastifyRequest, reply: FastifyReply) {
  const b = (req.body ?? {}) as Record<string, any>;
  const isForm = !String(req.headers['content-type'] ?? '').includes('json');
  const lang: Lang = b.lang === 'kk' ? 'kk' : 'ru';
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : null);
  const back = async () => {
    const [prod] = await withUser(null, async (c) =>
      (await c.query('SELECT slug, category_slug FROM v_catalog_product WHERE slug = $1', [str(b.product, 200)])).rows);
    return reply.redirect(prod ? `${U.product(lang, prod)}?review=sent#reviews` : U.home(lang), 303);
  };
  if (b.website) return isForm ? back() : { ok: true }; // скрытое поле заполняют только боты

  const now = Date.now();
  const hits = (reviewHits.get(req.ip) ?? []).filter((t) => now - t < 10 * 60_000);
  if (hits.length >= 3) return reply.code(429).send({ error: lang === 'kk' ? 'Тым көп пікір. Кейінірек қайталаңыз.' : 'Слишком много отзывов. Попробуйте позже.' });
  hits.push(now);
  reviewHits.set(req.ip, hits);

  await withUser(null, (c) => c.query('SELECT create_review($1, $2, $3, $4, $5)', [
    str(b.product, 200), str(b.name, 60), Number.parseInt(String(b.rating), 10) || null, str(b.body, 2000), lang,
  ]));
  return isForm ? back() : { ok: true };
}

// ---------- Регистрация ----------
export async function registerSite(app: FastifyInstance) {
  // Форма без JavaScript присылает application/x-www-form-urlencoded
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 20_000 },
    (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));

  // Один адрес у страницы: /catalog → /catalog/ (301), иначе поисковик видит дубли
  app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return;
    const [path, query] = req.url.split('?');
    if (path.endsWith('/') || /\.[a-z0-9]+$/i.test(path) || /^\/(api|media|assets|health)(\/|$)/.test(path)) return;
    return reply.redirect(path + '/' + (query ? '?' + query : ''), 301);
  });

  // Заглушка: все страницы сайта отвечают 503 (поисковики поймут, что это временно). CRM, API, картинки и файлы роботов работают.
  app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return;
    const path = req.url.split('?')[0];
    if (/^\/(api|media|assets|crm|health)(\/|$)/.test(path) || /\.[a-z0-9]+$/i.test(path)) return;
    const d = await data();
    if (!d.settings.maintenance) return;
    return reply.code(503).header('Content-Type', 'text/html; charset=utf-8').header('Retry-After', '3600')
      .header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff')
      .send(pageMaintenance(path === '/kk' || path.startsWith('/kk/') ? 'kk' : 'ru', d));
  });

  const html = (reply: FastifyReply, body: string, code = 200) => reply.code(code)
    .header('Content-Type', 'text/html; charset=utf-8')
    .header('Cache-Control', code === 200 ? 'public, max-age=60, stale-while-revalidate=600' : 'no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .header('Referrer-Policy', 'strict-origin-when-cross-origin')
    .send(body);
  const notFound = async (reply: FastifyReply, l: Lang) => html(reply, page404(l, await data()), 404);

  for (const l of ['ru', 'kk'] as Lang[]) {
    const p = pre(l);
    app.get(`${p}/`, async (_req, reply) => html(reply, pageHome(l, await data())));
    app.get(`${p}/catalog/`, async (_req, reply) => html(reply, pageCatalog(l, await data())));
    app.get(`${p}/catalog/:cat/`, async (req, reply) => {
      const d = await data();
      const cat = d.cats.find((c) => c.slug === (req.params as any).cat);
      return cat ? html(reply, pageCatalog(l, d, cat)) : notFound(reply, l);
    });
    // Товар живёт внутри своей категории. Если категорию товара сменили — старый адрес ведёт на новый.
    app.get(`${p}/catalog/:cat/:slug/`, async (req, reply) => {
      const { cat, slug } = req.params as any;
      const d = await data();
      const [prod] = await withUser(null, async (c) =>
        (await c.query('SELECT * FROM v_catalog_product WHERE slug = $1', [slug])).rows);
      if (!prod) return notFound(reply, l);
      if (prod.category_slug !== cat) return reply.redirect(U.product(l, prod), 301);
      return html(reply, pageProduct(l, d, prod, (req.query as any)?.review === 'sent'));
    });
    // Прежние адреса /product/<товар>/ (ссылки в заявках, закладки) — постоянная переадресация
    app.get(`${p}/product/`, async (_req, reply) => reply.redirect(U.catalog(l), 301));
    app.get(`${p}/product/:slug/`, async (req, reply) => {
      const [prod] = await withUser(null, async (c) =>
        (await c.query('SELECT slug, category_slug FROM v_catalog_product WHERE slug = $1', [(req.params as any).slug])).rows);
      return prod ? reply.redirect(U.product(l, prod), 301) : notFound(reply, l);
    });
    app.get(`${p}/delivery/`, async (_req, reply) => html(reply, pageDelivery(l, await data())));
    app.get(`${p}/contacts/`, async (_req, reply) => html(reply, pageContacts(l, await data())));
    app.get(`${p}/thanks/`, async (_req, reply) => html(reply, pageThanks(l, await data())));
    app.get(`${p}/:city/`, async (req, reply) => {
      const d = await data();
      const slug = (req.params as any).city;
      const c = d.cities.find((x) => x.slug === slug);
      if (c) return html(reply, pageCity(l, d, c));
      // Не город — страница из CRM (политика, «О нас» …); адреса городов и страниц не пересекаются (проверяет база)
      const pg = sitePage(d, slug);
      return pg ? html(reply, pageStatic(l, d, pg)) : notFound(reply, l);
    });
    app.get(`${p}/:city/:cat/`, async (req, reply) => {
      const d = await data();
      const { city, cat } = req.params as any;
      const c = d.cities.find((x) => x.slug === city);
      const k = d.cats.find((x) => x.slug === cat);
      return c && k ? html(reply, pageCity(l, d, c, k)) : notFound(reply, l);
    });
  }

  app.get('/sitemap.xml', async (_req, reply) => reply.type('application/xml; charset=utf-8').header('Cache-Control', 'public, max-age=3600').send(sitemap(await data())));
  const favicon = readFileSync(`${ASSETS}/favicon.ico`);
  app.get('/favicon.ico', async (_req, reply) => reply.type('image/x-icon').header('Cache-Control', 'public, max-age=604800').send(favicon));
  app.get('/robots.txt', async (_req, reply) => reply.type('text/plain; charset=utf-8').send(robots()));
  app.get('/llms.txt', async (_req, reply) => reply.type('text/plain; charset=utf-8').header('Cache-Control', 'public, max-age=3600').send(llms(await data(), false)));
  app.get('/llms-full.txt', async (_req, reply) => reply.type('text/plain; charset=utf-8').header('Cache-Control', 'public, max-age=3600').send(llms(await data(), true)));

  app.post('/api/leads', postLead);
  app.post('/api/reviews', postReview);

  // Неизвестный адрес: для API — JSON, для сайта — страница 404 на нужном языке
  app.setNotFoundHandler(async (req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Не найдено' });
    return notFound(reply, req.url.startsWith('/kk/') ? 'kk' : 'ru');
  });
}
