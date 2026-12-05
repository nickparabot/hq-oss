"""hq-connect broker (HQ Connect, R-BROKER-1).

The only holder of the Composio project key. Tenants reach it with a per-(tenant, profile) bearer;
identity always comes from that bearer, never from fields in a request (SR-C3, BR-3).
"""

__version__ = "0.1.0"
