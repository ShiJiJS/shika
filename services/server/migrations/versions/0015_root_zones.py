"""Add root zones (library vs inbox) for unified main/staging library."""

from alembic import op

revision = "0015"
down_revision = "0014"


def upgrade():
    op.execute(
        "ALTER TABLE roots ADD COLUMN zone VARCHAR NOT NULL DEFAULT 'library' CHECK (zone IN ('library','inbox'))"
    )


def downgrade():
    op.drop_column("roots", "zone")
