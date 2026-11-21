-- =====================================================================
-- 16_reviews.sql — отзывы о товарах.
--  * Покупатель оставляет отзыв на странице товара (без входа) — только через create_review.
--  * Новый отзыв не виден на сайте, пока руководитель не опубликует его в разделе «⭐ Отзывы».
--  * Сайт читает только опубликованные отзывы (v_site_reviews).
-- =====================================================================
\set ON_ERROR_STOP on

CREATE TABLE reviews (
  id           serial PRIMARY KEY,
  product_id   int NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  rating       smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body         text NOT NULL CHECK (length(btrim(body)) BETWEEN 3 AND 2000),
  lang         text NOT NULL DEFAULT 'ru' CHECK (lang IN ('ru', 'kk')),
  status       text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'approved', 'rejected')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  moderated_at timestamptz,
  moderated_by int REFERENCES users(id)
);
CREATE INDEX reviews_status_idx ON reviews (status, created_at DESC);
CREATE INDEX reviews_product_idx ON reviews (product_id) WHERE status = 'approved';

-- Отзыв с сайта: проверяем товар, обрезаем лишнее. Не больше 20 новых отзывов к одному товару за сутки — защита от потока спама.
CREATE FUNCTION create_review(p_product_slug text, p_name text, p_rating int, p_body text, p_lang text)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_product int; v_id int;
BEGIN
  SELECT id INTO v_product FROM products WHERE slug = p_product_slug AND published AND active;
  IF v_product IS NULL THEN RAISE EXCEPTION 'Товар не найден'; END IF;
  IF coalesce(btrim(p_name), '') = '' THEN RAISE EXCEPTION 'Укажите имя'; END IF;
  IF p_rating IS NULL OR p_rating NOT BETWEEN 1 AND 5 THEN RAISE EXCEPTION 'Поставьте оценку от 1 до 5'; END IF;
  IF length(btrim(coalesce(p_body, ''))) < 3 THEN RAISE EXCEPTION 'Напишите текст отзыва'; END IF;
  IF (SELECT count(*) FROM reviews WHERE product_id = v_product AND created_at > now() - interval '1 day') >= 20 THEN
    RAISE EXCEPTION 'Слишком много отзывов, попробуйте завтра';
  END IF;
  INSERT INTO reviews (product_id, name, rating, body, lang)
  VALUES (v_product, left(btrim(p_name), 60), p_rating, left(btrim(p_body), 2000), CASE WHEN p_lang = 'kk' THEN 'kk' ELSE 'ru' END)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- Кто и когда проверил отзыв — записывает база
CREATE FUNCTION reviews_before_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    NEW.moderated_at := now();
    NEW.moderated_by := current_app_user_id();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reviews_before_update BEFORE UPDATE ON reviews FOR EACH ROW EXECUTE FUNCTION reviews_before_update();

-- Права: читают все сотрудники; публикует, отклоняет и удаляет руководитель. Текст отзыва не меняется.
REVOKE EXECUTE ON FUNCTION create_review(text, text, int, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION create_review(text, text, int, text, text) TO st_app;
GRANT SELECT, DELETE ON reviews TO st_app;
GRANT UPDATE (status) ON reviews TO st_app;
ALTER TABLE reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_all ON reviews FOR SELECT TO st_app USING (has_app_user());
CREATE POLICY owner_update ON reviews FOR UPDATE TO st_app USING (is_owner()) WITH CHECK (is_owner());
CREATE POLICY owner_delete ON reviews FOR DELETE TO st_app USING (is_owner());

-- Для сайта (без входа): только опубликованные отзывы опубликованных товаров
CREATE VIEW v_site_reviews AS
SELECT r.id, r.product_id, p.slug AS product_slug, cat.slug AS category_slug, p.name AS product_name, p.name_kk AS product_name_kk,
       r.name, r.rating, r.body, r.lang, r.created_at
FROM reviews r
JOIN products p ON p.id = r.product_id AND p.published AND p.active
JOIN categories cat ON cat.id = p.category_id
WHERE r.status = 'approved';
GRANT SELECT ON v_site_reviews TO st_app;
