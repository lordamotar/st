-- =====================================================================
-- 17_permissions.sql — права сотрудников по блокам, сброс и смена пароля, профиль.
--  * users.perms — что ещё, кроме продаж, можно менеджеру (галочки в «Сотрудники → ⚙️ Доступы»):
--      products  — товары: карточки, фото, цены, категории
--      stock     — склад: поступление, списание, перемещение, инвентаризация
--      discounts — подтверждать заказы со скидкой выше порога
--      reviews   — публиковать и удалять отзывы
--      site      — страницы сайта, вопросы-ответы, тексты категорий
--      branches  — филиалы
--      refs      — справочники
--    Руководителю доступно всё. Сотрудники, доступы, закуп и маржа — только руководителю.
--  * Сброс пароля руководителем: временный пароль, при входе сотрудник обязан задать свой.
--  * Профиль: сотрудник сам меняет имя, телефон и пароль (зная текущий).
--  * После смены пароля прежние входы этого сотрудника перестают действовать (session_ok).
-- =====================================================================
\set ON_ERROR_STOP on

ALTER TABLE users
  ADD COLUMN perms text[] NOT NULL DEFAULT '{}'
    CHECK (perms <@ ARRAY['products', 'stock', 'discounts', 'reviews', 'site', 'branches', 'refs']),
  ADD COLUMN must_change_password boolean NOT NULL DEFAULT false;

CREATE FUNCTION has_perm(p text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT is_owner() OR EXISTS (SELECT 1 FROM users u WHERE u.id = current_app_user_id() AND u.active AND p = ANY (u.perms))
$$;

CREATE FUNCTION require_perm(p text) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT has_perm(p) THEN
    RAISE EXCEPTION 'Нет права «%»: его выдаёт руководитель в разделе «Сотрудники»', CASE p
      WHEN 'products' THEN 'Товары' WHEN 'stock' THEN 'Склад' WHEN 'discounts' THEN 'Скидки' WHEN 'reviews' THEN 'Отзывы'
      WHEN 'site' THEN 'Сайт' WHEN 'branches' THEN 'Филиалы' WHEN 'refs' THEN 'Справочники' ELSE p END
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END $$;

REVOKE EXECUTE ON FUNCTION has_perm(text), require_perm(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION has_perm(text), require_perm(text) TO st_app;

-- ---------- Функции: проверка «руководитель» → проверка права ----------
-- Берём текущее тело функции из базы и меняем ровно указанный кусок; если куска нет — миграция падает.
CREATE FUNCTION pg_temp.swap(fn text, old text, new text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE def text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = fn;
  IF def IS NULL OR position(old IN def) = 0 THEN RAISE EXCEPTION 'В функции % не найдено: %', fn, old; END IF;
  EXECUTE replace(def, old, new);
END $$;

SELECT pg_temp.swap('add_receipt', 'PERFORM require_owner();', 'PERFORM require_perm(''stock'');');
SELECT pg_temp.swap('transfer_stock', 'PERFORM require_owner();', 'PERFORM require_perm(''stock'');');
SELECT pg_temp.swap('write_off', 'PERFORM require_owner();', 'PERFORM require_perm(''stock'');');
SELECT pg_temp.swap('set_stock_after_count', 'PERFORM require_owner();', 'PERFORM require_perm(''stock'');');
SELECT pg_temp.swap('approve_order', 'PERFORM require_owner();', 'PERFORM require_perm(''discounts'');');
SELECT pg_temp.swap('price_change_owner_only', 'AND NOT is_owner() THEN', 'AND NOT has_perm(''products'') THEN');
SELECT pg_temp.swap('price_change_owner_only', 'Цену меняет только руководитель', 'Цену меняет руководитель или сотрудник с правом «Товары»');
SELECT pg_temp.swap('order_items_after_insert', 'AND o.status = ''confirmed'' AND NOT is_owner() THEN',
                    'AND o.status = ''confirmed'' AND NOT has_perm(''discounts'') THEN');
SELECT pg_temp.swap('orders_before_update', E'IF NOT owner THEN\n        RAISE EXCEPTION ''Скидку выше порога подтверждает только руководитель'';',
                    E'IF NOT has_perm(''discounts'') THEN\n        RAISE EXCEPTION ''Скидку выше порога подтверждает руководитель или сотрудник с правом «Скидки»'';');

-- ---------- Правила доступа к таблицам ----------
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('products', 'has_perm(''products'')'), ('product_variants', 'has_perm(''products'')'), ('product_images', 'has_perm(''products'')'),
      ('categories', 'has_perm(''products'') OR has_perm(''site'')'),
      ('cities', 'has_perm(''branches'')'),
      ('sources', 'has_perm(''refs'')'), ('payment_methods', 'has_perm(''refs'')'), ('delivery_methods', 'has_perm(''refs'')'),
      ('client_cities', 'has_perm(''refs'')'), ('settings', 'has_perm(''refs'')'),
      ('pages', 'has_perm(''site'')'), ('faq', 'has_perm(''site'')')) AS t(tbl, cond)
  LOOP
    EXECUTE format('DROP POLICY owner_insert ON %I', r.tbl);
    EXECUTE format('DROP POLICY owner_update ON %I', r.tbl);
    EXECUTE format('CREATE POLICY perm_insert ON %I FOR INSERT TO st_app WITH CHECK (%s)', r.tbl, r.cond);
    EXECUTE format('CREATE POLICY perm_update ON %I FOR UPDATE TO st_app USING (%s) WITH CHECK (%s)', r.tbl, r.cond, r.cond);
  END LOOP;
  FOR r IN SELECT * FROM (VALUES ('product_images', 'has_perm(''products'')'), ('pages', 'has_perm(''site'')'),
                                 ('faq', 'has_perm(''site'')'), ('reviews', 'has_perm(''reviews'')')) AS t(tbl, cond)
  LOOP
    EXECUTE format('DROP POLICY owner_delete ON %I', r.tbl);
    EXECUTE format('CREATE POLICY perm_delete ON %I FOR DELETE TO st_app USING (%s)', r.tbl, r.cond);
  END LOOP;
END $$;
DROP POLICY owner_update ON reviews;
CREATE POLICY perm_update ON reviews FOR UPDATE TO st_app USING (has_perm('reviews')) WITH CHECK (has_perm('reviews'));

-- ---------- Пароли ----------
-- Сброс руководителем: временный пароль (его придумывает сервер), при входе — обязательная смена
CREATE FUNCTION reset_password(p_user_id int, p_password text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_owner();
  IF length(coalesce(p_password, '')) < 8 THEN RAISE EXCEPTION 'Пароль должен быть не короче 8 символов'; END IF;
  UPDATE user_logins SET password_hash = crypt(p_password, gen_salt('bf')), updated_at = now() WHERE user_id = p_user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'У сотрудника ещё нет входа: задайте логин и пароль кнопкой «Дать доступ»'; END IF;
  UPDATE users SET must_change_password = true WHERE id = p_user_id;
END $$;

-- Смена своего пароля: нужен текущий. Возвращает момент смены (мс) — с него начинается новый вход.
CREATE FUNCTION change_my_password(p_old text, p_new text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE me int := current_app_user_id(); at timestamptz;
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'Войдите в систему'; END IF;
  IF NOT EXISTS (SELECT 1 FROM user_logins WHERE user_id = me AND password_hash = crypt(coalesce(p_old, ''), password_hash)) THEN
    RAISE EXCEPTION 'Текущий пароль указан неверно';
  END IF;
  IF length(coalesce(p_new, '')) < 8 THEN RAISE EXCEPTION 'Новый пароль должен быть не короче 8 символов'; END IF;
  IF p_new = p_old THEN RAISE EXCEPTION 'Новый пароль должен отличаться от текущего'; END IF;
  UPDATE user_logins SET password_hash = crypt(p_new, gen_salt('bf')), updated_at = now() WHERE user_id = me RETURNING updated_at INTO at;
  UPDATE users SET must_change_password = false WHERE id = me;
  RETURN ceil(extract(epoch FROM at) * 1000)::bigint;
END $$;

-- Свой профиль: имя и телефон (город, роль и права меняет руководитель)
CREATE FUNCTION update_my_profile(p_full_name text, p_phone text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE me int := current_app_user_id();
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'Войдите в систему'; END IF;
  IF coalesce(btrim(p_full_name), '') = '' THEN RAISE EXCEPTION 'Укажите имя'; END IF;
  UPDATE users SET full_name = left(btrim(p_full_name), 100), phone = nullif(btrim(coalesce(p_phone, '')), '') WHERE id = me;
END $$;

-- Вход ещё действует: сотрудник активен и пароль не меняли после входа (p_since — момент входа, мс)
CREATE FUNCTION session_ok(p_user_id int, p_since bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM users u LEFT JOIN user_logins l ON l.user_id = u.id
                 WHERE u.id = p_user_id AND u.active
                   AND (l.updated_at IS NULL OR l.updated_at <= to_timestamp(p_since / 1000.0)))
$$;

REVOKE EXECUTE ON FUNCTION reset_password(int, text), change_my_password(text, text), update_my_profile(text, text), session_ok(int, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reset_password(int, text), change_my_password(text, text), update_my_profile(text, text), session_ok(int, bigint) TO st_app;
