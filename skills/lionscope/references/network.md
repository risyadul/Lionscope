# Network: requests, bodies and mocked error states

Capture needs SDK 0.9.0+ and `Lionscope.okHttpInterceptor()` in the app's OkHttpClient.

# Network: "what does the app call?" and error states

1. `get_network --window 5m`, filtered with `--status 5xx`, `--host <host>`, `--text <url part>` or
   `--mocked true`; then `get_network_request --id <id>` for headers, timings and, only if the server allows
   bodies, the bodies.
2. To test an error or slow state without a backend (device control):
   `set_network_mock --url <url> --match exact --action respond --status 500` (`--match` takes `exact`, `prefix`
   or `glob`; `--action` also takes `timeout` and `connection_error`; `--delayMs 3000` slows any answer). Have the
   user repeat the flow, check the screen, then `clear_network_mocks`. Mocks belong to the session; clear the
   ones you set.
3. Capture needs `Lionscope.okHttpInterceptor()` added to the app's OkHttpClient, and the release dependency
   above. `status` shows whether the link can capture (`sdk.network`), not whether the interceptor is there: if
   capture is on but `get_network` stays empty while the app clearly uses the network, the interceptor is
   probably missing.
4. Negotiated device protocol 14 preserves original Network values, including auth and cookie headers, URL
   credentials and captured body text; older links retain redaction. Body texts follow the enabled-by-default Network bodies permission and client restrictions. The dashboard can copy complete captured requests as cURL; it explains unavailable captures.
