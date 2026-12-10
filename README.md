# Shopify expiring offline tokens: reference migration

Public Shopify apps still using **non-expiring offline access tokens** are delisted from the App Store on **Jan 1, 2027** (no new installs), merchants see admin warnings from **Jan 15**, and Admin API requests with those tokens return **HTTP 403 from Apr 1, 2027** ([Shopify changelog](https://shopify.dev/changelog/migrate-to-expiring-offline-access-tokens-before-january-2027)).

The migration itself is a few lines. The hard parts are the ones that break in production: many workers refreshing the same shop at once, crashes between Shopify's response and your database write, and the one-way exchange of every existing install's token.

**PR #1** adds a tested reference implementation of those parts. Read the diff, run the tests, adapt it to your stack.

Built by [Shearpin](https://shearpin.dev): fixed-price help with Shopify and NetSuite API cutoffs.
