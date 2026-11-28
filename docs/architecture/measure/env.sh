# Local measurement environment (NOT production). Postgres 16 on this machine, trust auth.
export APP_ENV=development PORT=3301 STORE_ID=store_m CELL_ID=cell_m CHANNEL_TOKEN=measure-channel-token-0123456789 MODE=both
export DATABASE_URL=postgres://postgres@127.0.0.1:5544/m1 SUPERADMIN_USER=ops SUPERADMIN_PASSWORD=ops-long-random-pass-1 COOKIE_SECRET=cookie-secret-cookie-secret-cookie-0123
export STRIPE_SECRET_KEY=sk_test_localonly STRIPE_WEBHOOK_SECRET=whsec_localonly STRIPE_CONNECTED_ACCOUNT_ID=acct_localonly FEE_BP=50
export MERCHANT_EMAIL=owner@m.test MERCHANT_PASSWORD=Measure-owner-pass-123 CONTROL_SECRET=cccccccccccccccccccccccccccccccccccccccccccc
