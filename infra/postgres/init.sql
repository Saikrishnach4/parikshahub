-- One Postgres server, one database and one login per service.
-- A service's login can only reach its own database, which enforces
-- "no service reads another's database" at the database level.
-- These passwords only protect a local demo; production uses a secret manager.
DO $$
DECLARE
  svc text;
BEGIN
  FOREACH svc IN ARRAY ARRAY['registration','payments','exam','scanning','scoring','lookup','notifications'] LOOP
    EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', svc, svc || '-local');
  END LOOP;
END $$;

CREATE DATABASE registration OWNER registration;
CREATE DATABASE payments OWNER payments;
CREATE DATABASE exam OWNER exam;
CREATE DATABASE scanning OWNER scanning;
CREATE DATABASE scoring OWNER scoring;
CREATE DATABASE lookup OWNER lookup;
CREATE DATABASE notifications OWNER notifications;

REVOKE CONNECT ON DATABASE registration, payments, exam, scanning, scoring, lookup, notifications FROM PUBLIC;
GRANT CONNECT ON DATABASE registration TO registration;
GRANT CONNECT ON DATABASE payments TO payments;
GRANT CONNECT ON DATABASE exam TO exam;
GRANT CONNECT ON DATABASE scanning TO scanning;
GRANT CONNECT ON DATABASE scoring TO scoring;
GRANT CONNECT ON DATABASE lookup TO lookup;
GRANT CONNECT ON DATABASE notifications TO notifications;
