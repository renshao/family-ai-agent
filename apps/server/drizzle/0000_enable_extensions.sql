-- Extensions the schema depends on. Runs before any table is created.
-- citext: case-insensitive text, used for @handles so "Mia" and "mia" collide.
CREATE EXTENSION IF NOT EXISTS citext;
