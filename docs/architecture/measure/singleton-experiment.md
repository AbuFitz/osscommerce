# Vendure process-wide configuration experiment (28 Nov 2026, Vendure 3.8.2)

Source: `@vendure/core/dist/config/config-helpers.js` keeps `let activeConfig;` at module level, and `getConfig()` is called from `ConfigService`, `bootstrap`, `plugin.module`, `shipping-method.entity`, `order.entity`, `round-money` and others.

Experiment (tsx script, not kept): call `setConfig` for "tenant A" (port 3001, database `merchant_a`), then for "tenant B" (port 3002, database `merchant_b`).

Observed: after tenant B, `getConfig()` (what every internal caller uses) returns tenant B's configuration, not tenant A's. A second Vendure application in the same Node process therefore replaces the first one's configuration for all internal readers. One Vendure application per process; "pooled compute" across several databases is not possible.
