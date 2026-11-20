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
    $('#price').textContent = v.price;
    $('#sku').textContent = v.sku;
    $('#stock').textContent = v.cities.length
      ? `✓ ${kk ? 'Салондарда бар' : 'В наличии в салонах'}: ${v.cities.join(', ')}`
      : (kk ? 'Қазір тапсырыспен: өтінім қалдырыңыз, менеджер мерзімін айтады.' : 'Сейчас под заказ: оставьте заявку, менеджер назовёт срок.');
    const sku = $('#lead input[name=sku]');
    if (sku) sku.value = v.sku;
    if (v.img && mainImg) mainImg.src = v.img;
  }));
  document.querySelectorAll('.thumbs button').forEach((b) => b.addEventListener('click', () => {
    if (mainImg) mainImg.src = b.dataset.img;
    document.querySelectorAll('.thumbs button').forEach((x) => x.classList.toggle('on', x === b));
  }));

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
