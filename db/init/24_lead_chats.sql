-- =====================================================================
-- 24_lead_chats.sql — заявки с сайта в Telegram: у каждого филиала свой чат.
--  * cities.tg_chat_id — ID группы или канала филиала (заполняется в «🏢 Филиалы»). Пусто — в Telegram не шлём.
--  * Бот тот же, что для оповещений безопасности (токен — в «🛡 Безопасность»): его нужно добавить в группу филиала.
--  * lead_tg(id) — всё для сообщения о новой заявке; сайт работает без входа сотрудника, поэтому SECURITY DEFINER.
-- =====================================================================
\set ON_ERROR_STOP on

ALTER TABLE cities ADD COLUMN tg_chat_id text CHECK (tg_chat_id ~ '^-?[0-9]{1,20}$|^@[A-Za-z0-9_]{5,32}$');

CREATE FUNCTION lead_tg(p_id int) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'token', (SELECT tg_token FROM security_settings), 'chat', c.tg_chat_id, 'city', c.name,
    'name', l.name, 'phone', l.phone, 'message', l.message, 'preorder', l.preorder, 'lang', l.lang,
    'product', p.name, 'variant', v.name, 'sku', v.sku, 'utm_source', l.utm->>'utm_source', 'at', l.created_at)
  FROM leads l
  JOIN cities c ON c.id = l.city_id
  LEFT JOIN products p ON p.id = l.product_id
  LEFT JOIN product_variants v ON v.id = l.variant_id
  WHERE l.id = p_id AND c.tg_chat_id IS NOT NULL
$$;
REVOKE EXECUTE ON FUNCTION lead_tg(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lead_tg(int) TO st_app;
