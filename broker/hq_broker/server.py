"""uvicorn runner. TLS ends at the Coolify proxy; the broker speaks plain HTTP on its own network."""

from __future__ import annotations

import logging
from typing import Mapping

import uvicorn

from . import __version__
from .app import BrokerApp
from .config import Config
from .secretfile import Secret
from .store import Store

log = logging.getLogger("hq_broker")


def make_server(config: Config, store: Store, secrets: Mapping[str, Secret]) -> uvicorn.Server:
    del secrets  # E2/E3 hand them to the Composio client and the webhook verifier
    app = BrokerApp(store, config.limits)
    uv_config = uvicorn.Config(
        app.asgi,
        host=config.host,
        port=config.port,
        access_log=False,  # our own metadata-only line (app._EdgeMiddleware)
        log_config=None,
        server_header=False,
        proxy_headers=False,
        timeout_keep_alive=5,
        limit_concurrency=256,
        h11_max_incomplete_event_size=16 * 1024,
        lifespan="off",
    )
    return uvicorn.Server(uv_config)


def serve(config: Config, store: Store, secrets: Mapping[str, Secret]) -> int:
    server = make_server(config, store, secrets)
    log.info("hq-connect broker %s listening on %s:%d", __version__, config.host, config.port)
    server.run()
    return 0
