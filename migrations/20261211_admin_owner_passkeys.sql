-- Prepared additive owner passkey migration. No credentials or invitations are seeded.
-- Validate on an isolated database before any separately approved production migration.
BEGIN;

CREATE TABLE admin_owner_passkeys (
  id varchar(2048) PRIMARY KEY,
  admin_user_id varchar NOT NULL REFERENCES admin_users(id) ON DELETE RESTRICT,
  google_subject varchar(128) NOT NULL,
  public_key text NOT NULL,
  counter bigint NOT NULL,
  enrollment_digest varchar(64) NOT NULL,
  enrolled_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT admin_owner_passkeys_id_check CHECK (id ~ '^[A-Za-z0-9_-]+$'),
  CONSTRAINT admin_owner_passkeys_subject_check CHECK (google_subject ~ '^[0-9]{1,128}$'),
  CONSTRAINT admin_owner_passkeys_key_check CHECK (length(public_key) <= 16384 AND public_key ~ '^[A-Za-z0-9_-]+$'),
  CONSTRAINT admin_owner_passkeys_counter_check CHECK (counter BETWEEN 0 AND 4294967295),
  CONSTRAINT admin_owner_passkeys_enrollment_check CHECK (enrollment_digest ~ '^[a-f0-9]{64}$')
);

CREATE UNIQUE INDEX admin_owner_passkeys_enrollment_unique ON admin_owner_passkeys (enrollment_digest);
CREATE UNIQUE INDEX admin_owner_passkeys_active_unique ON admin_owner_passkeys (admin_user_id) WHERE revoked_at IS NULL;

CREATE TABLE admin_owner_passkey_challenges (
  admin_user_id varchar PRIMARY KEY REFERENCES admin_users(id) ON DELETE CASCADE,
  google_subject varchar(128) NOT NULL,
  binding varchar(256) NOT NULL,
  purpose text NOT NULL,
  challenge varchar(256) NOT NULL,
  expires_at timestamptz NOT NULL,
  CONSTRAINT admin_owner_passkey_challenges_subject_check CHECK (google_subject ~ '^[0-9]{1,128}$'),
  CONSTRAINT admin_owner_passkey_challenges_binding_check CHECK (length(binding) > 0),
  CONSTRAINT admin_owner_passkey_challenges_purpose_check CHECK (purpose IN ('registration', 'authentication')),
  CONSTRAINT admin_owner_passkey_challenges_value_check CHECK (challenge ~ '^[A-Za-z0-9_-]+$')
);

-- Preserve revoked passkeys and consumed invitation digests during recovery.
COMMIT;
