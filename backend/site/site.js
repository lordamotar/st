// Сайт работает и без этого файла: форма отправится обычным POST, цвета — переключатели.
// Здесь только удобства: маска телефона, смена цвета без перезагрузки, отправка заявки без ухода со страницы.
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const kk = document.documentElement.lang === 'kk';

  // Рекламные метки первого визита: сохраняем на сессию и отправляем с заявкой
  const UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'gclid', 'yclid', 'fbclid'];
  let utm = {};
  try {
    const q = new URLSearchParams(location.search);
    const fresh = Object.fromEntries(UTM.filter((k) => q.get(k)).map((k) => [k, q.get(k)]));
    if (Object.keys(fresh).length) sessionStorage.setItem('utm', JSON.stringify(fresh));
    utm = JSON.parse(sessionStorage.getItem('utm') || '{}');
  } catch { /* без меток */ }

  // Телефон: 10 цифр после +7, вид (700) 000-00-00; 8 или 7 в начале при вставке отбрасываем
  const digits = (v) => {
    let d = v.replace(/\D/g, '');
    if (d.length > 10 && /^[78]/.test(d)) d = d.slice(1);
    return d.slice(0, 10);
  };
  const fmt = (d) => [d.slice(0, 3) && `(${d.slice(0, 3)}${d.length >= 3 ? ')' : ''}`, d.slice(3, 6) && ' ' + d.slice(3, 6),
    d.slice(6, 8) && '-' + d.slice(6, 8), d.slice(8, 10) && '-' + d.slice(8, 10)].filter(Boolean).join('');
  document.querySelectorAll('input[name=phone]').forEach((el) =>
    el.addEventListener('input', () => { el.value = fmt(digits(el.value)); }));

  // Цвет товара: цена, артикул, наличие и фото
  const vars = $('#variants') && JSON.parse($('#variants').textContent);
  const mainImg = $('#main-img');
  document.querySelectorAll('input[name=variant]').forEach((r) => r.addEventListener('change', () => {
    const v = vars.find((x) => String(x.id) === r.value);
    $('#price-now').textContent = v.price;
    $('#price-old').textContent = v.old ?? ''; // зачёркнутая РРЦ — только у цвета с акцией
    $('#price-old').hidden = !v.old;
    $('#sku').textContent = v.sku;
    $('#stock').textContent = v.stock; // наличие или предзаказ — текст готовит сервер
    $('#stock').classList.toggle('pre', v.pre);
    const btn = $('#lead-btn');
    if (btn) btn.textContent = v.pre ? btn.dataset.pre : btn.dataset.std;
    const sku = $('#lead input[name=sku]');
    if (sku) sku.value = v.sku;
    if (v.img && mainImg) mainImg.src = v.img;
  }));
  document.querySelectorAll('.thumbs button').forEach((b) => b.addEventListener('click', () => {
    if (mainImg) mainImg.src = b.dataset.img;
    document.querySelectorAll('.thumbs button').forEach((x) => x.classList.toggle('on', x === b));
  }));

  // Слайдер главной: смена раз в 7 секунд, пауза при наведении и фокусе, без автосмены при «уменьшить движение».
  // Видео играет только на видимом слайде.
  const slider = $('[data-slider]');
  if (slider) {
    const slides = [...slider.querySelectorAll('.slide')];
    const dots = [...slider.querySelectorAll('[data-go]')];
    let cur = 0;
    let timer = null;
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const go = (i) => {
      cur = (i + slides.length) % slides.length;
      slides.forEach((s, k) => {
        const on = k === cur;
        s.classList.toggle('on', on);
        if (on) s.removeAttribute('aria-hidden'); else s.setAttribute('aria-hidden', 'true');
        s.querySelectorAll('a').forEach((a) => { if (on) a.removeAttribute('tabindex'); else a.tabIndex = -1; });
        const v = s.querySelector('video');
        if (v) { if (on) { v.preload = 'auto'; v.play().catch(() => {}); } else v.pause(); }
      });
      dots.forEach((d, k) => d.setAttribute('aria-current', k === cur));
    };
    const stop = () => { clearInterval(timer); timer = null; };
    const play = () => { if (!calm && slides.length > 1 && !timer) timer = setInterval(() => go(cur + 1), 7000); };
    slider.classList.add('js');
    $('[data-prev]', slider)?.addEventListener('click', () => { go(cur - 1); stop(); play(); });
    $('[data-next]', slider)?.addEventListener('click', () => { go(cur + 1); stop(); play(); });
    dots.forEach((d) => d.addEventListener('click', () => { go(Number(d.dataset.go)); stop(); play(); }));
    slider.addEventListener('mouseenter', stop);
    slider.addEventListener('mouseleave', play);
    slider.addEventListener('focusin', stop);
    slider.addEventListener('focusout', play);
    document.addEventListener('visibilitychange', () => (document.hidden ? stop() : play()));
    // Свайп на телефоне
    let x0 = null;
    slider.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; }, { passive: true });
    slider.addEventListener('touchend', (e) => {
      if (x0 === null) return;
      const dx = e.changedTouches[0].clientX - x0;
      if (Math.abs(dx) > 40) { go(cur + (dx < 0 ? 1 : -1)); stop(); play(); }
      x0 = null;
    });
    play();
  }

  // Контакты: вкладки городов. Открытый город — в адресе (#semey), ссылку можно отправить клиенту.
  // У панелей id другие (salon-…), поэтому браузер не прокручивает страницу к ним — вкладки остаются на виду.
  const tabs = $('[data-tabs]');
  if (tabs) {
    const links = [...tabs.querySelectorAll('[role=tab]')];
    const panels = [...tabs.querySelectorAll('[role=tabpanel]')];
    const show = (slug) => {
      const id = (panels.find((p) => p.dataset.slug === slug) ?? panels.find((p) => p.dataset.first === 'true'))?.dataset.slug;
      panels.forEach((p) => { p.hidden = p.dataset.slug !== id; });
      links.forEach((a) => { const on = a.dataset.slug === id; a.classList.toggle('on', on); a.setAttribute('aria-selected', on); });
    };
    tabs.classList.add('js');
    links.forEach((a) => a.addEventListener('click', (e) => {
      e.preventDefault();
      const slug = a.dataset.slug;
      history.replaceState(null, '', '#' + slug);
      show(slug);
    }));
    window.addEventListener('hashchange', () => show(location.hash.slice(1)));
    show(location.hash.slice(1));
  }

  // Отзыв без перезагрузки страницы: публикуется после проверки руководителем
  const rf = $('#review-form');
  if (rf) {
    const rmsg = $('.form-msg', rf);
    const say = (text, ok) => { rmsg.textContent = text; rmsg.className = 'form-msg ' + (ok ? 'ok' : 'err'); };
    rf.addEventListener('submit', async (e) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(rf));
      if (!d.name.trim()) return say(kk ? 'Атыңызды жазыңыз' : 'Укажите имя');
      if (d.body.trim().length < 3) return say(kk ? 'Пікір мәтінін жазыңыз' : 'Напишите текст отзыва');
      const btn = $('button[type=submit]', rf);
      btn.disabled = true;
      try {
        const res = await fetch(rf.action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.error || (kk ? 'Жіберу мүмкін болмады' : 'Не удалось отправить'));
        rf.classList.add('sent');
        say(kk ? 'Рақмет! Пікір тексерілгеннен кейін сайтта шығады.' : 'Спасибо! Отзыв появится на сайте после проверки.', true);
      } catch (x) {
        say(x.message);
        btn.disabled = false;
      }
    });
  }

  // Заявка без перезагрузки страницы
  const form = $('#lead');
  if (!form) return;
  const msg = $('.form-msg', form);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(form));
    const say = (text, ok) => { msg.textContent = text; msg.className = 'form-msg ' + (ok ? 'ok' : 'err'); };
    if (!d.name.trim()) return say(kk ? 'Атыңызды жазыңыз' : 'Укажите имя');
    if (digits(d.phone).length !== 10) return say(kk ? 'Телефонды толық жазыңыз: +7 және 10 цифр' : 'Введите телефон полностью: +7 и 10 цифр');
    const btn = $('button[type=submit]', form);
    btn.disabled = true;
    try {
      const res = await fetch(form.action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...d, phone: '7' + digits(d.phone), utm }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || (kk ? 'Жіберу мүмкін болмады' : 'Не удалось отправить'));
      form.classList.add('sent');
      say(kk ? 'Рақмет! Өтінім қабылданды — менеджер жұмыс уақытында хабарласады.' : 'Спасибо! Заявка принята — менеджер перезвонит в рабочее время.', true);
      // Цель для аналитики, если она подключена
      if (window.ym && window.YM_ID) window.ym(window.YM_ID, 'reachGoal', 'lead');
      if (window.gtag) window.gtag('event', 'generate_lead');
    } catch (x) {
      say(x.message);
      btn.disabled = false;
    }
  });
})();
