-- =====================================================================
-- 18_slides.sql — слайдер на главной сайта (раздел «🌐 Сайт → Слайдер»).
--  * Слайд: заголовок, текст, кнопка со ссылкой, фото или видео; порядок и «показывать».
--  * Пока нет ни одного показанного слайда, главная показывает обычный первый экран.
--  * Меняют руководитель и сотрудники с правом «Сайт» (has_perm из 17_permissions.sql).
-- =====================================================================
\set ON_ERROR_STOP on

CREATE TABLE slides (
  id             serial PRIMARY KEY,
  title          text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  title_kk       text CHECK (length(title_kk) <= 120),
  text           text CHECK (length(text) <= 300),
  text_kk        text CHECK (length(text_kk) <= 300),
  button_text    text CHECK (length(button_text) <= 40),
  button_text_kk text CHECK (length(button_text_kk) <= 40),
  -- Ссылка кнопки: свой адрес (/catalog/stoly/) или внешний https://
  link           text CHECK (link ~ '^(/[^/]|/$|https://)'),
  media_url      text CHECK (media_url ~ '^/media/[a-z0-9-]+\.(webp|mp4|webm)$'),
  media_type     text CHECK (media_type IN ('image', 'video')),
  published      boolean NOT NULL DEFAULT true,
  sort_order     int NOT NULL DEFAULT 0,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((media_url IS NULL) = (media_type IS NULL))
);
CREATE TRIGGER slides_touch BEFORE UPDATE ON slides FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON slides TO st_app;
GRANT USAGE ON SEQUENCE slides_id_seq TO st_app;
ALTER TABLE slides ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_all ON slides FOR SELECT TO st_app USING (has_app_user());
CREATE POLICY perm_insert ON slides FOR INSERT TO st_app WITH CHECK (has_perm('site'));
CREATE POLICY perm_update ON slides FOR UPDATE TO st_app USING (has_perm('site')) WITH CHECK (has_perm('site'));
CREATE POLICY perm_delete ON slides FOR DELETE TO st_app USING (has_perm('site'));

-- Для сайта (без входа): только показанные слайды
CREATE VIEW v_site_slides AS
SELECT id, title, title_kk, text, text_kk, button_text, button_text_kk, link, media_url, media_type, sort_order
FROM slides WHERE published;
GRANT SELECT ON v_site_slides TO st_app;
