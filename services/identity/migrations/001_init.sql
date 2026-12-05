CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  role text NOT NULL,
  name text NOT NULL,
  email text,
  phone text,
  password_hash text NOT NULL,
  application_no text,
  department_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON users (lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_application_no_uq ON users (application_no) WHERE application_no IS NOT NULL;
CREATE INDEX IF NOT EXISTS users_role_idx ON users (role);
