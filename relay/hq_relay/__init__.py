"""hq-relay: the HQ push relay (R1). Contract: docs/protocol/push-relay.md.

Content-free by construction: the only thing it ever sends a phone is the FCM data map
{v, b, e, p} (SR-14). It stores only (backend_id, device_push_token, platform, created_at) per
registration (SR-16) and logs no tokens, event ids, payloads or keys.
"""

__version__ = "0.1.0"
