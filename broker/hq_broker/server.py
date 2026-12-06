"""uvicorn runner. TLS ends at the Coolify proxy; the broker speaks plain HTTP on its own network."""

from __future__ import annotations

import logging
from typing import Mapping

import uvicorn

from . import __version__
from .app import BrokerApp
from .calls import ToolGateway
from .catalog import load_catalog
from .composio_http import HttpComposio
from .config import Config
from .connect import ConnectService
from .oidc import HttpVisaOidc
from .secretfile import Secret
from .store import Store
from .visa import JwksFile, VisaVerifier

log = logging.getLogger("hq_broker")


def make_connect(config: Config, store: Store,
                 secrets: Mapping[str, Secret]) -> ConnectService | None:
    """The E3 connect flow, when its public settings exist (G3 hostname, G5 Visa clients)."""
    cs = config.connect
    if not cs.enabled:
        log.info("connect flow off (HQC_PUBLIC_ORIGIN / Visa client ids not set)")
        return None
    composio = HttpComposio(secrets["composio_api_key"], cs.composio_base_url)
    verifier = VisaVerifier(issuer=cs.visa_issuer, audience=cs.public_origin,
                            jwks=JwksFile(cs.jwks_path))
    oidc = HttpVisaOidc(issuer=cs.visa_issuer, client_id=cs.web_client_id)
    return ConnectService(store, composio, cs, verifier=verifier, oidc=oidc)


def make_server(config: Config, store: Store, secrets: Mapping[str, Secret]) -> uvicorn.Server:
    # E2: the Composio key goes only into the HTTP client; E3/E7 take the webhook secret.
    gateway = ToolGateway(store, load_catalog(), HttpComposio(secrets["composio_api_key"]))
    # The webhook secret is E7's.
    app = BrokerApp(store, config.limits, gateway=gateway,
                    connect=make_connect(config, store, secrets))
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
