import logging
import sys

from app.core.config import Settings
from app.core.observability import ContextFilter, JsonLogFormatter
from app.core.search_log_redaction import install_access_log_redaction
from app.core.sql_error_redaction import install_log_record_redaction


def configure_logging(settings: Settings) -> None:
    level = getattr(logging, settings.log_level.upper(), logging.INFO)
    # Avant tout handler : couvre aussi ceux qu'uvicorn a posés en ligne de commande.
    install_log_record_redaction()
    install_access_log_redaction()

    handler = logging.StreamHandler(sys.stdout)
    handler.addFilter(ContextFilter())
    if settings.app_env in ("preprod", "prod"):
        handler.setFormatter(JsonLogFormatter())
    else:
        handler.setFormatter(
            logging.Formatter(
                "%(asctime)s %(levelname)s [%(name)s] "
                "req=%(request_id)s user=%(user_id)s %(message)s"
            )
        )

    root = logging.getLogger()
    root.handlers.clear()
    root.setLevel(level)
    root.addHandler(handler)

    logging.getLogger("uvicorn.access").setLevel(level)
    logging.getLogger("sqlalchemy.engine").setLevel(
        logging.INFO if settings.debug else logging.WARNING,
    )
