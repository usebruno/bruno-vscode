// Public, self-signed loopback certificate and test-only private key.
// Never use these credentials outside tests. Verification is disabled in the
// stalled-proxy tests so the fixture's validity dates do not affect them.
export const proxyTestTls = {
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgpdjIfBKZVK+Dl5GZ
NtB5zlfdfAnJ9Juyem3oucBmDeihRANCAASyoYBPXYi2LafW3LnHujl65+0wum+E
j3mv61uP0Y5z0EFoArPwiwJ/7P0IxUxfUkRkS1Gs3ywDdpGKC9+JSwgw
-----END PRIVATE KEY-----`,
  cert: `-----BEGIN CERTIFICATE-----
MIIBmTCCAT+gAwIBAgIUN0apf53PM2YddqECu8t6dBsI0hwwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIwODE5MjMzMVoXDTM2MTIwNTE5
MjMzMVowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEsqGAT12Iti2n1ty5x7o5euftMLpvhI95r+tbj9GOc9BBaAKz8IsCf+z9
CMVMX1JEZEtRrN8sA3aRigvfiUsIMKNvMG0wHQYDVR0OBBYEFK6aDQGvNnTZg4es
fB7JEBRvCj89MB8GA1UdIwQYMBaAFK6aDQGvNnTZg4esfB7JEBRvCj89MA8GA1Ud
EwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0hwR/AAABMAoGCCqGSM49
BAMCA0gAMEUCIQCQbOonCODxPFpPYYqej6j3HMQ2QBpAZ80UkhFp9ZZbswIgMNgj
6++zVBr+qxAlNUYolYcAhFSiIEitqi5yylfigdQ=
-----END CERTIFICATE-----`
};

// The destination certificate intentionally has no SAN for the loopback proxy.
// Use only for tests; validity is fixed so test runs are independent of generation time.
export const destinationTestTls = {
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgq6jXFvbk0fPFwxKO
kd0zFV1IAj6XPyYSap53IMA24WmhRANCAARCwmX+jTcw/cNSCXDnHCJfru9LT7/k
tlrbyHreS4W9RMaDZNWqBat0wSUmzuD8GDZSLlQ6gncZKvobywMZ2Iiw
-----END PRIVATE KEY-----`,
  cert: `-----BEGIN CERTIFICATE-----
MIIBeDCCAR2gAwIBAgIUV/FYt7V/2nDSnXHNMjHAZPB/aZMwCgYIKoZIzj0EAwIw
HjEcMBoGA1UEAwwTb3JpZ2luLmV4YW1wbGUudGVzdDAeFw0yMDAxMDEwMDAwMDBa
Fw00MDAxMDEwMDAwMDBaMB4xHDAaBgNVBAMME29yaWdpbi5leGFtcGxlLnRlc3Qw
WTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARCwmX+jTcw/cNSCXDnHCJfru9LT7/k
tlrbyHreS4W9RMaDZNWqBat0wSUmzuD8GDZSLlQ6gncZKvobywMZ2IiwozkwNzAk
BgNVHREEHTAbhwTAAAIKghNvcmlnaW4uZXhhbXBsZS50ZXN0MA8GA1UdEwEB/wQF
MAMBAf8wCgYIKoZIzj0EAwIDSQAwRgIhANb20Svmo+FmNafjP5EDaiT3i2mGXhgN
eRsHkwp7i0xoAiEA+5RXo6jwFk9w3KZQvluyU6VBh7/nkr+pUCylwXP1PuE=
-----END CERTIFICATE-----`
};
