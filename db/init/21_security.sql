-- =====================================================================
-- 21_security.sql — раздел «🛡 Безопасность»: оповещения в Telegram.
--  * security_settings — одна строка: токен бота, чат, какие события присылать. Читает и меняет только руководитель.
--    Токен в журнал действий не пишется (свой триггер аудита) и в программу отдаётся только скрытым.
--  * При записи в журнал событий безопасности база шлёт сигнал pg_notify('security', …): сервер слушает канал
--    и отправляет сообщение. Сигнал идёт от базы, поэтому сработает при любом способе изменения.
--  * security_event(id) — подробности события для текста сообщения (имена, адрес, сколько попыток, новый ли адрес).
-- =====================================================================
\set ON_ERROR_STOP on

CREATE TABLE security_settings (
  id         boolean PRIMARY KEY DEFAULT true CHECK (id),     -- всегда одна строка
  tg_token   text CHECK (tg_token ~ '^[0-9]{5,15}:[A-Za-z0-9_-]{30,60}$'),
  tg_chat_id text CHECK (tg_chat_id ~ '^-?[0-9]{1,20}$|^@[A-Za-z0-9_]{5,32}$'),
  alerts     jsonb NOT NULL DEFAULT '{"bruteforce": true, "new_ip": true, "accounts": true}',
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO security_settings DEFAULT VALUES;

GRANT SELECT, UPDATE ON security_settings TO st_app;
ALTER TABLE security_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_read ON security_settings FOR SELECT TO st_app USING (is_owner());
CREATE POLICY owner_update ON security_settings FOR UPDATE TO st_app USING (is_owner()) WITH CHECK (is_owner());
CREATE TRIGGER security_touch BEFORE UPDATE ON security_settings FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Журнал: что поменяли, но без токена
CREATE FUNCTION audit_security_settings() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO audit_log (app_user_id, db_user, table_name, row_id, action, old_data, new_data)
  VALUES (current_app_user_id(), session_user, 'security_settings', '1', 'UPDATE',
          jsonb_build_object('tg_chat_id', OLD.tg_chat_id, 'alerts', OLD.alerts, 'tg_token', CASE WHEN OLD.tg_token IS NULL THEN 'нет' ELSE 'задан' END),
          jsonb_build_object('tg_chat_id', NEW.tg_chat_id, 'alerts', NEW.alerts,
            'tg_token', CASE WHEN NEW.tg_token IS NULL THEN 'нет' WHEN NEW.tg_token IS DISTINCT FROM OLD.tg_token THEN 'заменён' ELSE 'задан' END));
  RETURN NULL;
END $$;
CREATE TRIGGER audit AFTER UPDATE ON security_settings FOR EACH ROW EXECUTE FUNCTION audit_security_settings();

-- Для отправки сообщений сервер читает настройки без входа сотрудника (из обработчика сигнала)
CREATE FUNCTION security_tg() RETURNS security_settings
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$ SELECT * FROM security_settings $$;

-- Подробности события из журнала для текста оповещения
CREATE FUNCTION security_event(p_id bigint) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE a audit_log; ip text; res jsonb;
BEGIN
  SELECT * INTO a FROM audit_log WHERE id = p_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  ip := a.new_data->>'ip';
  res := jsonb_build_object('table', a.table_name, 'action', a.action, 'at', a.at, 'ip', ip, 'ua', a.new_data->>'ua',
    'actor', (SELECT full_name FROM users WHERE id = a.app_user_id),
    'actor_role', (SELECT role FROM users WHERE id = a.app_user_id),
    'target', (SELECT full_name FROM users WHERE id::text = a.row_id AND a.table_name IN ('users', 'user_logins')));
  IF a.action = 'LOGIN_FAILED' THEN
    -- Сколько неудачных попыток с этого адреса за 15 минут и какие логины пробовали
    res := res || (SELECT jsonb_build_object('fails', count(*), 'logins', coalesce(jsonb_agg(DISTINCT new_data->>'login'), '[]'))
                   FROM audit_log WHERE table_name = 'session' AND action = 'LOGIN_FAILED'
                     AND new_data->>'ip' = ip AND at > a.at - interval '15 minutes' AND id <= a.id);
  ELSIF a.action = 'LOGIN' THEN
    -- Новый адрес: этот сотрудник не входил с него за последние 180 дней
    res := res || jsonb_build_object('new_ip', NOT EXISTS (
      SELECT 1 FROM audit_log WHERE table_name = 'session' AND action = 'LOGIN' AND app_user_id = a.app_user_id
        AND new_data->>'ip' = ip AND id < a.id AND at > a.at - interval '180 days'),
      'first_login', NOT EXISTS (SELECT 1 FROM audit_log WHERE table_name = 'session' AND action = 'LOGIN' AND app_user_id = a.app_user_id AND id < a.id));
  ELSIF a.table_name = 'users' THEN
    res := res || jsonb_build_object('old', a.old_data, 'new', a.new_data);
  END IF;
  RETURN res;
END $$;

-- Сигнал серверу: входы, логины и пароли, изменения сотрудников и их доступов
CREATE FUNCTION audit_notify_security() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.table_name IN ('session', 'user_logins')
     OR (NEW.table_name = 'users' AND (NEW.action <> 'UPDATE' OR
         (NEW.old_data - 'updated_at' - 'full_name' - 'phone') IS DISTINCT FROM (NEW.new_data - 'updated_at' - 'full_name' - 'phone'))) THEN
    PERFORM pg_notify('security', NEW.id::text);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER notify_security AFTER INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_notify_security();

-- Обзор для раздела «Безопасность»: неудачные входы по адресам и последние входы (только руководитель — журнал под RLS)
REVOKE EXECUTE ON FUNCTION security_tg(), security_event(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION security_tg(), security_event(bigint) TO st_app;
