"""add_quote_collection_timestamp

Revision ID: 91dc2b58a4ef
Revises: 28483445cc26
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "91dc2b58a4ef"
down_revision: Union[str, Sequence[str], None] = "28483445cc26"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "saved_selection",
        sa.Column(
            "collected_at",
            sa.DateTime(timezone=True),
            nullable=True,
            comment=(
                "When the application fetched this observation; null for "
                "historical/manual records without a trustworthy collection time."
            ),
        ),
    )
    op.create_index(
        "ix_saved_selection_source_collected",
        "saved_selection",
        ["source_provider", "collected_at"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index(
        "ix_saved_selection_source_collected", table_name="saved_selection"
    )
    op.drop_column("saved_selection", "collected_at")
