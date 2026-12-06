# Build-time rewrite of the addendum-1 v1.2 allowlist (the repo copy stays byte-identical).
# For every `request_body { max_size N }` block it inserts, just before that block and inside the
# same handle, a declared-length pre-check:
#
#     @hq_cap_<i> expression `{http.request.header.Content-Length} != "" && int({http.request.header.Content-Length}) > <bytes>`
#     @hq_drain_<i> expression `... > <bytes> && int({http.request.header.Content-Length}) <= 512000`
#     vars @hq_drain_<i> hq_drain "{http.request.body}"
#     respond @hq_cap_<i> 413
#
# Why: request_body max_size is enforced lazily while the proxy streams the body, so an upstream that
# answers before reading it (hermes 401s a bogus token) races the cap and the client sees 401/502
# instead of 413 (prod 2026-11-01). The pre-check answers 413 from the edge before any dial whenever
# the declared Content-Length exceeds the cap, so the status no longer depends on upstream timing.
# The drain: answering while the client is still uploading makes Traefik's HTTP/2 server reset the
# stream, and ~3% of clients lost the 413 (prod 2026-11-01, 300 KB row, curl 8.5 and 8.10). `vars`
# sorts before request_body and reads the declared body (Go stops at Content-Length) via the
# http.request.body placeholder, so the upload completes before the 413. Bounded at 512000 bytes,
# the same per-request buffer `request_buffers 512KB` already allows; above that the 413 is sent
# without draining. Nothing is proxied in either case.
# <bytes> uses the same units as request_body (go-humanize: KB = 1000, MB = 1000000), so the
# pre-check and the lazy cap agree to the byte. Matchers, paths, methods, credential shapes and caps
# are unchanged; chunked bodies (no Content-Length) keep the lazy cap as before.
# Directive order inside a handle: vars < request_body < respond < reverse_proxy, so respond is
# terminal and runs before any dial.
BEGIN { n = 0; drain = 512000 }
/^\t\trequest_body \{$/ {
	if ((getline nxt) <= 0) { print; exit 1 }
	if (match(nxt, /^\t\t\tmax_size [0-9]+(KB|MB)$/)) {
		split(nxt, f, " ")
		size = f[2]
		num = size; sub(/(KB|MB)$/, "", num)
		lim = num * ((size ~ /MB$/) ? 1000000 : 1000)
		n++
		cl = "{http.request.header.Content-Length}"
		over = sprintf("%s != \"\" && int(%s) > %d", cl, cl, lim)
		printf "\t\t@hq_cap_%d expression `%s`\n", n, over
		if (lim < drain) {
			printf "\t\t@hq_drain_%d expression `%s && int(%s) <= %d`\n", n, over, cl, drain
			printf "\t\tvars @hq_drain_%d hq_drain \"{http.request.body}\"\n", n
		}
		printf "\t\trespond @hq_cap_%d 413\n", n
	}
	print
	print nxt
	next
}
{ print }
END { if (n == 0) exit 2 }
